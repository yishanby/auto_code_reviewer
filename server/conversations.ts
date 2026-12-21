import { spawn } from 'node:child_process'
import { relative } from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { allowsWorkflow, type ConversationLink, type LocalConversation, type Project, type WorkItem } from '../shared/model'
import { codexProgram } from './codex'
import { git, matchOrigin } from './git'
import type { Store } from './store'
import { clean, contains, environment, InputError, localPath, messageOf } from './system'

const threadId = z.string().regex(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i)
const metadata = z.object({
  id: threadId, name: z.string().nullish(), cwd: z.string(), updatedAt: z.number(), ephemeral: z.boolean().optional(),
  status: z.object({ type: z.string() }).optional(), canAcceptDirectInput: z.boolean().nullish(),
  gitInfo: z.object({ originUrl: z.string().nullish(), branch: z.string().nullish(), sha: z.string().nullish() }).nullish(),
})
type Metadata = z.infer<typeof metadata>
export type ThreadReader = (thread?: string) => Promise<Metadata[]>

export const readThreads: ThreadReader = async thread => {
  const env = environment()
  if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME
  const child = spawn(codexProgram(), ['app-server', '--listen', 'stdio://'], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const input = createInterface({ input: child.stdout })
  const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`)
  const result: Metadata[] = []
  let request = 1
  const deadline = setTimeout(() => child.kill(), 15000)
  child.stdin.on('error', () => {})
  child.once('error', () => input.close())
  try {
    send({ id: request, method: 'initialize', params: { clientInfo: { name: 'reviewflow_local', title: 'ReviewFlow', version: '0.2.0' } } })
    for await (const line of input) {
      const message = JSON.parse(line)
      if (message.id !== request || message.method) continue
      if (message.error || !message.result) throw new InputError(thread ? '本机 Codex 找不到此会话。' : '无法读取本机 Codex 会话列表。')
      if (request === 1) {
        send({ method: 'initialized' })
      } else if (thread) {
        const record = metadata.parse(message.result.thread)
        return record.id === thread ? [record] : []
      } else {
        for (const entry of message.result.data) {
          const parsed = metadata.safeParse(entry)
          if (parsed.success) result.push(parsed.data)
        }
        if (!message.result.nextCursor || request >= 6) return result
      }
      request++
      if (thread) send({ id: request, method: 'thread/read', params: { threadId: thread, includeTurns: false } })
      else send({ id: request, method: 'thread/list', params: {
        limit: 100, cursor: message.result.nextCursor, sortKey: 'updated_at', useStateDbOnly: true,
        sourceKinds: ['cli', 'vscode', 'appServer', 'exec'], archived: false,
      } })
    }
    throw new InputError('本机 Codex 没有响应，请确认 CLI 支持 app-server。')
  } finally {
    clearTimeout(deadline)
    input.close()
    child.stdin.end()
    if (child.exitCode === null) {
      const cleanup = setTimeout(() => child.kill(), 2000)
      cleanup.unref()
      child.once('close', () => clearTimeout(cleanup))
    }
  }
}

export async function verifyLinkedTree(project: Project, item: WorkItem, cwd: string) {
  if (relative(localPath(cwd, true), cwd)) throw new InputError('会话目录已变更。')
  const root = localPath((await git(cwd, ['rev-parse', '--show-toplevel'])).trim(), true)
  if (!contains(root, cwd) || !matchOrigin(project, await git(root, ['remote', 'get-url', 'origin']))) throw new InputError('会话工作树不属于当前 PR 的仓库。')
  const status = (await git(root, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'])).split('\0')
  const matchesBranch = status.includes(`# branch.head ${item.source}`) || status.includes('# branch.head (detached)')
  if (!matchesBranch || !status.includes(`# branch.oid ${item.head}`)) throw new InputError('会话工作树的分支或 HEAD 与当前 PR 不一致。')
  if (status.some(line => line && !line.startsWith('# '))) throw new InputError('会话工作树有未提交改动。')
  return root
}

export class Conversations {
  constructor(readonly store: Store, readonly read: ThreadReader = readThreads) {}

  private target(id: string) {
    const item = this.store.get('item', id)
    const project = item && this.store.get('project', item.project)
    if (!item || item.closed || item.kind !== 'mine' || item.platform === 'local' || item.fork || !project?.enabled || !allowsWorkflow(project, 'mine') || project.platform !== item.platform) {
      throw new InputError('只能为已启用仓库中自己创建的同仓库开放 PR 关联会话。')
    }
    return { item, project }
  }

  async candidates(id: string, thread?: string): Promise<LocalConversation[]> {
    const { item, project } = this.target(id)
    const records = await this.read(thread ? threadId.parse(thread) : undefined)
    const linked = new Set(this.store.rows('conversation').filter(link => link.id !== item.session).map(link => link.thread))
    const managed = new Set(this.store.rows('session').flatMap(session => [session.thread, session.alternate]))
    const trees = this.store.rows('tree')
    const candidates: LocalConversation[] = []
    for (const record of records) {
      const info = record.gitInfo
      if (thread && record.id !== thread || record.ephemeral || !info?.originUrl || linked.has(record.id) || managed.has(record.id)) continue
      if (!thread && info.branch !== item.source && info.sha !== item.head) continue
      try {
        if (!matchOrigin(project, info.originUrl)) continue
        const cwd = localPath(record.cwd.replace(/^\\\\\?\\(?=[a-z]:)/i, ''), true)
        if (trees.some(tree => contains(tree.path, cwd))) continue
        candidates.push({ thread: record.id, cwd, branch: info.branch || '', updated: record.updatedAt * 1000,
          name: clean(record.name || `Codex · ${record.id.slice(-8)}`).slice(0, 140),
          busy: record.status?.type === 'active' || record.canAcceptDirectInput === false })
      } catch { continue }
    }
    return candidates.sort((left, right) => right.updated - left.updated)
  }

  async bind(value: unknown) {
    const input = z.object({ item: z.string().min(1).max(240), head: z.string().min(1).max(64), thread: threadId.nullable() }).strict().parse(value)
    const { item, project } = this.target(input.item)
    const previous = this.store.get('conversation', item.session)
    let next: ConversationLink | undefined
    if (input.thread) {
      const [candidate] = await this.candidates(item.id, input.thread)
      if (!candidate) throw new InputError('找不到匹配此仓库的独立本机会话。')
      if (candidate.busy) throw new InputError('这个会话正在使用，请稍后再试。')
      const cwd = await verifyLinkedTree(project, item, candidate.cwd)
      next = { id: item.session, machine: this.store.machineId, item: item.id, project: project.id, thread: candidate.thread, cwd, name: candidate.name, branch: item.source }
    }
    const current = this.target(item.id).item
    if (current.head !== input.head || current.head !== item.head || current.source !== item.source || current.session !== item.session ||
      previous?.thread !== this.store.get('conversation', item.session)?.thread) throw new InputError('PR 或会话已更新，请刷新。', 409)
    if (this.store.rows('run').some(job => job.session === item.session && ['queued', 'running'].includes(job.state))) throw new InputError('请等待当前作业结束再更换会话。', 409)
    if (next && this.store.rows('conversation').some(link => link.id !== item.session && link.thread === next.thread)) throw new InputError('此会话已关联其他 PR。', 409)
    this.store.transaction(() => {
      if (previous?.thread !== next?.thread) this.store.remove('claim', item.id)
      if (next) this.store.put('conversation', next)
      else this.store.remove('conversation', item.session)
      this.store.message(item.session, 'event', next ? '已关联原开发会话，验证时优先复用其工作树。' : '已解除原开发会话关联，保留原会话和工作树。', item.head)
    })
  }

  async resolve(item: WorkItem, project: Project) {
    const link = this.store.get('conversation', item.session)
    if (item.kind !== 'mine') return
    if (!link || link.item !== item.id || link.project !== project.id || link.machine && link.machine !== this.store.machineId ||
      project.ownership && !link.machine) {
      if (project.ownership) throw new InputError('请先关联本机 Codex 开发会话。', 409)
      return
    }
    try {
      const [candidate] = await this.candidates(item.id, link.thread)
      if (!candidate || candidate.busy || link.branch !== item.source || !contains(link.cwd, candidate.cwd)) throw new InputError('原会话不可用或正在使用。')
      const root = await verifyLinkedTree(project, item, candidate.cwd)
      if (relative(root, link.cwd)) throw new InputError('原会话的仓库根目录已变化。')
      return link
    } catch (error) {
      if (project.ownership) throw error
      this.store.message(item.session, 'event', `${messageOf(error)} 改用隔离的工作树和会话，未更改原目录。`, item.head)
    }
  }
}
