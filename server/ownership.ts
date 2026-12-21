import { z } from 'zod'
import { allowsWorkflow, type Project, type Settings, type WorkItem } from '../shared/model'
import type { Conversations } from './conversations'
import { transport, type Transport } from './providers/api'
import type { Store } from './store'
import { hash, InputError, randomId } from './system'

const empty = '0'.repeat(40)
const sha = z.string().regex(/^[0-9a-f]{40}$/)
const alias = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const entry = z.strictObject({ machine: z.uuid(), revision: z.uuid() })
const registry = z.strictObject({
  schema: z.literal(1), scope: z.string().length(64), owners: z.record(z.string().regex(/^[1-9]\d*$/), entry),
})
type Registry = z.infer<typeof registry>
type Snapshot = { head: string; data: Registry }
export type OwnershipApi = (project: Project, settings: Settings) => Transport

const change = { item: z.string().min(1), version: z.string().length(64), confirm: z.literal(true) }
export const ownershipCommand = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('machine') }),
  z.strictObject({ operation: z.literal('enable'), project: z.string().min(1), repository: z.string().min(1), alias, confirm: z.literal(true) }),
  z.strictObject({ operation: z.literal('status'), item: z.string().min(1) }),
  z.strictObject({ operation: z.literal('sessions'), item: z.string().min(1) }),
  z.strictObject({ operation: z.literal('bind'), item: z.string().min(1), head: sha, thread: z.uuid(), confirm: z.literal(true) }),
  z.strictObject({ operation: z.literal('claim'), ...change }),
  z.strictObject({ operation: z.literal('release'), ...change }),
  z.strictObject({ operation: z.literal('transfer'), ...change, machine: z.uuid() }),
])

function scopeFor(project: Project) {
  const config = project.ownership
  if (!config || project.platform !== 'azure' || !project.enabled || !project.viewer || !project.remoteId ||
    config.viewer !== project.viewer || config.repository !== project.remoteId) throw new InputError('未启用跨机器协调，或仓库、账号已变化。', 409)
  const branch = `users/${alias.parse(config.alias)}/reviewflow/ownership`
  if (project.branch === branch) throw new InputError('归属分支不能是默认分支。')
  const [org, team] = project.slug.split('/').map(encodeURIComponent)
  const root = `/${org}/${team}/_apis/git/repositories/${encodeURIComponent(project.remoteId)}`
  const scope = hash(JSON.stringify([project.remoteId, project.viewer, branch]))
  return { root, scope, ref: `refs/heads/${branch}` }
}

const file = '/reviewflow-ownership.json'

export class Ownership {
  private readonly cache = new Map<string, Snapshot>()
  private readonly changing = new Set<string>()

  constructor(private readonly store: Store, private readonly conversations: Conversations, private readonly apiFor: OwnershipApi = transport) {}

  private async read(project: Project, api: Transport): Promise<Snapshot> {
    const { root, scope, ref } = scopeFor(project)
    const query = new URLSearchParams({ filter: ref.slice(5), 'api-version': '7.1' })
    const refs = z.object({ value: z.array(z.object({ name: z.string(), objectId: sha })) }).parse(await api(`${root}/refs?${query}`))
    const row = refs.value.find(value => value.name === ref)
    if (!row) {
      if (refs.value.length) throw new InputError('归属分支路径存在冲突。', 409)
      return { head: empty, data: { schema: 1, scope, owners: {} } }
    }
    // Only the immutable file is cached. Every ownership decision checks the live ref.
    const cached = this.cache.get(scope)
    if (cached?.head === row.objectId) return cached
    const params = new URLSearchParams({ path: file, 'versionDescriptor.versionType': 'commit',
      'versionDescriptor.version': row.objectId, includeContent: 'true', '$format': 'json', 'api-version': '7.1' })
    const contents = z.object({ content: z.string(), commitId: sha.optional() }).parse(await api(`${root}/items?${params}`))
    const data = registry.parse(JSON.parse(contents.content))
    if (data.scope !== scope || contents.commitId && contents.commitId !== row.objectId) throw new InputError('归属记录与仓库、账号或提交不匹配。', 409)
    const result = { head: row.objectId, data }
    this.cache.set(scope, result)
    return result
  }

  private async save(project: Project, api: Transport, before: Snapshot, data: Registry) {
    const { root, ref } = scopeFor(project)
    // One conditional push creates the metadata commit and advances only the dedicated ref.
    const response = await api(`${root}/pushes?api-version=7.1`, {
      refUpdates: [{ name: ref, oldObjectId: before.head }],
      commits: [{ comment: 'ReviewFlow: update PR ownership [skip ci]', changes: [{
        changeType: before.head === empty ? 'add' : 'edit', item: { path: file },
        newContent: { content: JSON.stringify(data), contentType: 'rawtext' },
      }] }],
    })
    const receipt = z.object({ refUpdates: z.array(z.object({ name: z.string(), oldObjectId: sha, newObjectId: sha })).length(1) }).safeParse(response)
    const update = receipt.success ? receipt.data.refUpdates[0] : undefined
    if (!update || update.name !== ref || update.oldObjectId !== before.head || update.newObjectId === empty || update.newObjectId === before.head) {
      throw new InputError('归属写入回执异常，请先查询远端状态，不要重复提交。', 409)
    }
    const latest = await this.read(project, api)
    if (latest.head !== update.newObjectId || JSON.stringify(latest.data) !== JSON.stringify(data)) {
      throw new InputError('归属写入后版本发生变化，请重新查询。', 409)
    }
    return latest
  }

  private target(id: string) {
    const item = this.store.get('item', id)
    const project = item && this.store.get('project', item.project)
    if (!item || item.kind !== 'mine' || item.fork || !project || item.platform !== 'azure' ||
      !Number.isSafeInteger(item.number) || item.number < 1 || !item.authorId || item.authorId.toLowerCase() !== project.viewer?.toLowerCase()) {
      throw new InputError('仅支持当前 ADO 账号本人创建的同仓库 PR。', 409)
    }
    const { ref } = scopeFor(project)
    if ([item.source, item.target].some(branch => `refs/heads/${branch}` === ref)) throw new InputError('归属分支不能用于 PR 源或目标。')
    return { item, project, ref }
  }

  private describe(id: string, snapshot: Snapshot) {
    const { item, project, ref } = this.target(id)
    const link = this.store.get('conversation', item.session)
    const machine = this.store.machineId
    const owner = snapshot.data.owners[item.number]
    const state = !owner ? 'unclaimed' : owner.machine === machine ? 'local' : 'other'
    const linked = link?.machine === machine && link.item === id && link.project === project.id && link.branch === item.source
    const version = hash(JSON.stringify([snapshot.head, ref, machine, id, item.head, item.source, item.target, item.closed, link?.thread, project.identity, project.mode, allowsWorkflow(project, 'mine')]))
    return { item: id, ref, machine, owner: owner?.machine, state, linked, version,
      claimedHere: state === 'local' && this.store.localClaim(item)?.revision === owner.revision }
  }

  async command(input: z.output<typeof ownershipCommand>) {
    if (input.operation === 'machine') return { machine: this.store.machineId }
    if (input.operation === 'enable') {
      const project = this.store.get('project', input.project)
      if (!project?.enabled || !allowsWorkflow(project, 'mine') || project.platform !== 'azure' || !project.remoteId || !project.viewer || project.slug !== input.repository) {
        throw new InputError('请核对已同步的 Azure DevOps 仓库和账号。')
      }
      if (project.ownership && project.ownership.alias !== input.alias) throw new InputError('已配置其他归属分支，不能切换。', 409)
      const busy = this.store.rows('run').some(job => {
        if (!['running', 'queued'].includes(job.state)) return false
        const item = this.store.get('item', job.item)
        return item?.project === project.id && item.kind === 'mine'
      })
      if (busy) {
        throw new InputError('请等待本仓库的 PR 维护作业结束。', 409)
      }
      const ownership = project.ownership ?? { alias: input.alias, viewer: project.viewer, repository: project.remoteId }
      const next = { ...project, ownership }
      const { ref } = scopeFor(next)
      const machine = this.store.machineId
      this.store.put('project', next)
      return { project: next.id, ref, machine }
    }
    const { item, project } = this.target(input.item)
    if (!allowsWorkflow(project, 'mine') && !['status', 'release', 'transfer'].includes(input.operation)) {
      throw new InputError('请先开启「管理我的 PR」。', 409)
    }
    if (input.operation === 'sessions') {
      const candidates = await this.conversations.candidates(item.id)
      return { item: item.id, head: item.head, candidates: candidates.map(({ thread, branch, busy, updated }) => ({ thread, branch, busy, updated })) }
    }
    if (input.operation === 'bind') {
      await this.conversations.bind({ item: item.id, head: input.head, thread: input.thread })
      return { item: item.id, linked: true }
    }
    const settings = this.store.settings
    const api = this.apiFor(project, settings)
    const snapshot = await this.read(project, api)
    const view = this.describe(item.id, snapshot)
    if (input.operation === 'status') return view
    if (this.changing.has(item.id) || input.version !== view.version) throw new InputError('归属或 PR 版本已变化，请重新查询。', 409)
    this.changing.add(item.id)
    try {
      const owners = { ...snapshot.data.owners }
      if (input.operation === 'claim') {
        if (item.closed || view.state === 'other') throw new InputError('PR 已关闭或由其他机器持有，不能抢占。', 409)
        if (!await this.conversations.resolve(item, project)) throw new InputError('请先关联本机开发会话。', 409)
        if (!owners[item.number]) owners[item.number] = { machine: view.machine, revision: randomId() }
      } else {
        if (view.state !== 'local') throw new InputError('只有当前持有机器可移交或释放。', 409)
        if (input.operation === 'release') delete owners[item.number]
        else {
          if (item.closed || input.machine === view.machine) throw new InputError('目标机器或 PR 状态无效。')
          owners[item.number] = { machine: input.machine, revision: randomId() }
        }
      }
      const user = z.object({ id: z.string() })
      const account = z.object({ authenticatedUser: user, authorizedUser: user.optional() }).parse(await api(
        `/${encodeURIComponent(project.slug.split('/')[0])}/_apis/connectionData?connectOptions=1&api-version=7.1-preview.1`))
      if ((account.authorizedUser ?? account.authenticatedUser).id.toLowerCase() !== project.viewer?.toLowerCase()) {
        throw new InputError('ADO 登录账号已变化，未修改归属。', 409)
      }
      if (this.describe(item.id, snapshot).version !== input.version || this.store.settings.azureIdentity !== settings.azureIdentity ||
        this.store.rows('run').some(job => job.item === item.id && ['running', 'queued'].includes(job.state))) {
        throw new InputError('PR、配置或作业已发生变化，请等待后重新查询。', 409)
      }
      const after = input.operation === 'claim' && view.state === 'local' ? snapshot :
        await this.save(project, api, snapshot, { ...snapshot.data, owners })
      if (input.operation === 'claim') {
        const link = this.store.get('conversation', item.session)
        if (!link || this.describe(item.id, snapshot).version !== input.version) throw new InputError('本地绑定已变化，请重新核对归属。', 409)
        this.store.put('claim', { id: item.id, machine: view.machine, revision: owners[item.number].revision, thread: link.thread })
      } else this.store.remove('claim', item.id)
      return this.describe(item.id, after)
    } finally { this.changing.delete(item.id) }
  }

  async verify(item: WorkItem, revision: string | undefined) {
    const { project } = this.target(item.id)
    if (!allowsWorkflow(project, 'mine')) throw new InputError('此仓库已停用「管理我的 PR」。', 409)
    const claim = this.store.localClaim(item)
    if (!claim || !revision || revision !== claim.revision || this.changing.has(item.id)) throw new InputError('未持有当前本机会话的 PR 归属。', 409)
    const snapshot = await this.read(project, this.apiFor(project, this.store.settings))
    const owner = snapshot.data.owners[item.number]
    if (owner?.machine !== claim.machine || owner.revision !== revision || this.changing.has(item.id) || this.store.localClaim(item)?.revision !== revision) {
      throw new InputError('远端 PR 归属已变更，停止本机作业。', 409)
    }
  }
}
