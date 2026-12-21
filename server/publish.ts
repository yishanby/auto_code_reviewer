import { allowsWorkflow, isWork, label, type Checkout, type Project, type WorkItem } from '../shared/model'
import { gitAuth, remoteUrl } from './auth'
import { changedFiles, changesDigest, git, inspectTree, refName, remoteHead, revision } from './git'
import { Store } from './store'
import { hash } from './system'
import type { PlatformClient } from './providers/api'

export async function once(store: Store, key: string, send: (marker: string) => Promise<string | void>) {
  const id = hash(key)
  const record = store.get('publication', id)
  if (record?.state === 'sent') return record.result
  if (record) throw new Error('上次远端写入没有收到确认，为避免重复发布，已停止。请核对远端结果。')
  store.put('publication', { id, state: 'sending' })
  const result = await send(`<!-- reviewflow:${id.slice(0, 24)} -->`)
  store.put('publication', { id, state: 'sent', result: result || undefined })
  return result
}

export async function assertHead(client: Pick<PlatformClient, 'checkHead'>, item: WorkItem) {
  if (await client.checkHead(item) !== item.head) throw new Error('PR 提交已变化，未对旧版本执行操作，等待重新同步。')
}

export function allowedBranch(project: Project, item: WorkItem, branch: string) {
  const safe = refName(branch)
  const protectedNames = ['head', 'main', 'master', 'develop', 'production', project.branch, item.target].filter(Boolean).map(entry => entry!.toLowerCase())
  return allowsWorkflow(project, item.kind) && project.platform !== 'local' && project.mode === 'publish' && project.test !== 'none' && !item.fork &&
    item.kind !== 'review' && !protectedNames.includes(safe.toLowerCase()) && !item.draft && !item.closed &&
    (isWork(item) ? (item.linkedBranch === safe || safe.startsWith('codex/reviewflow-')) : item.source === safe)
}

export interface PushTarget {
  current: () => Promise<string>
  send: (sha: string) => Promise<void>
}

function remoteTarget(store: Store, project: Project, tree: Checkout, signal: AbortSignal): PushTarget {
  const settings = store.settings
  return {
    current: () => remoteHead(tree.source, project, settings, tree.branch, signal),
    async send(sha) {
      await git(tree.path, ['push', '--porcelain', remoteUrl(project), `${sha}:refs/heads/${refName(tree.branch)}`], { env: await gitAuth(project, settings), signal, timeout: 180000 })
    },
  }
}

export async function publishTree(store: Store, project: Project, item: WorkItem, tree: Checkout, client: PlatformClient, signal: AbortSignal, assertCurrent: () => void, verified: string,
  target = remoteTarget(store, project, tree, signal), verifyOwner?: () => Promise<void>) {
  if (!allowedBranch(project, item, tree.branch) || tree.readOnly || tree.blocked) throw new Error('此分支不允许自动推送，变更已保存在独立工作树。')
  if (tree.session !== item.session || tree.project !== project.id || item.project !== project.id) throw new Error('工作项与目标仓库不一致。')
  const status = await inspectTree(tree)
  if (status.head !== tree.sha || !status.changed) throw new Error('工作树版本或改动与预期不符，未发布。')
  const files = await changedFiles(tree)
  if (!files.length) throw new Error('没有可发布的文件。')
  const expected = isWork(item) && !item.linkedBranch ? '' : tree.sha
  const remote = await target.current()
  if (expected !== remote) throw new Error('目标分支已经变化或同名分支已存在，未覆盖远端改动。')
  if (!isWork(item)) await assertHead(client, item)
  assertCurrent()
  const title = `ReviewFlow: ${label(item)} ${item.title.replace(/[\r\n]/g, ' ').slice(0, 110)}`
  await git(tree.path, ['--literal-pathspecs', 'add', '-A', '--', ...files], { signal })
  await git(tree.path, ['diff', '--cached', '--check'], { signal })
  const staged = await git(tree.path, ['diff', '--cached', '--name-only', '--no-renames', '-z'], { signal })
  if (!staged || staged.split('\0').some(file => file && !files.includes(file))) throw new Error('暂存文件与已验证范围不符。')
  if (await changesDigest(tree) !== verified) throw new Error('暂存改动和验证时的内容不符。')
  assertCurrent()
  await git(tree.path, ['commit', '--quiet', '-m', title], { signal })
  const sha = await revision(tree.path, 'HEAD')
  const saved: Checkout = { ...tree, sha, changed: false, changeHash: undefined, blocked: '本地提交尚未确认推送' }
  store.put('tree', saved)
  assertCurrent()
  if (await target.current() !== expected) throw new Error('等待提交期间远端分支已变化，已保留本地提交。')
  await verifyOwner?.()
  assertCurrent()
  await target.send(sha)
  if (await target.current() !== sha) throw new Error('远端未确认该提交，已保留工作树。')
  const pushed = { ...saved, pushed: sha, blocked: undefined }
  store.put('tree', pushed)
  if (isWork(item)) {
    assertCurrent()
    const reference = item.kind === 'issue' ? `Closes #${item.number}` : `AB#${item.number}`
    const body = [reference, item.url, '由 ReviewFlow 在独立工作树中完成，已通过配置的本地测试。'].filter(Boolean).join('\n\n')
    const result = await once(store, `create:${item.id}`, async marker => JSON.stringify(await client.createPr(item, tree.branch, item.target, `${body}\n\n${marker}`)))
    if (!result) throw new Error('未收到新建 PR 的结果。')
    const created: { number: number; url: string } = JSON.parse(result)
    return { ...pushed, createdPr: created }
  }
  return { ...pushed, createdPr: undefined }
}
