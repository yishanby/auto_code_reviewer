import { identityFor, isTask, mine, originOf, repoKey, type Message, type PullRequest, type Repository, type Task, type WorkItem, type Workspace } from './domain'

export interface Worktree {
  key: string
  session: string
  project: string
  source: string
  path: string
  ref: string
  readOnly: boolean
  managed: boolean
  dirty: boolean
  unpushed: boolean
}

export interface LocalWorkspace {
  root: string
  sources: Record<string, string>
  trees: Worktree[]
  drafts: Record<string, string>
}

export const defaultRoot = '%USERPROFILE%\\.codex\\worktrees'

export function threadKey(item: WorkItem) {
  return isTask(item) ? item.id : item.taskId ?? item.id
}

export function workItems(state: Workspace): WorkItem[] {
  return [...state.prs, ...state.tasks]
}

export function currentItem(state: Workspace, session: string) {
  return workItems(state).find(item => threadKey(item) === session)
}

function shortId(key: string) {
  let hash = 2166136261
  for (const letter of key) hash = Math.imul(hash ^ letter.charCodeAt(0), 16777619)
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 7)
}

export function revision(pr: PullRequest) {
  return shortId(`${pr.id}-${pr.revision ?? 0}`)
}

function directoryName(value: string) {
  return value.replace(/[^\p{L}\p{N}._-]/gu, '-').replace(/^\.+$/, 'repo')
}

export function sourcePath(local: LocalWorkspace, repo: Repository) {
  const key = repoKey(repo)
  return local.sources[key] || `%USERPROFILE%\\.reviewflow\\repos\\${shortId(key)}\\${directoryName(repo.repo)}`
}

export function pathValue(input: string) {
  const path = input.trim()
  return (path.startsWith('/') ? path : path.replaceAll('/', '\\')).replace(/[\\/]+$/, '')
}

export function pathError(value: string, state: Workspace, project?: Repository) {
  const path = pathValue(value)
  if (!path || !/^(?:[A-Za-z]:\\|%USERPROFILE%\\|\/).+/i.test(path) || /(^|[\\/])\.{1,2}([\\/]|$)/.test(path) || /[<>|?*"\x00-\x1f]/.test(path)) {
    return '请输入完整的本地目录，不能是磁盘根目录或包含相对路径。'
  }
  const normalize = (value: string) => pathValue(value).toLowerCase().replace(/[\\/]+/g, '/') + '/'
  const nested = (value: string) => normalize(path).startsWith(normalize(value)) || normalize(value).startsWith(normalize(path))
  if (project && nested(state.local.root)) return '源码目录和 Worktree 根目录必须分开。'
  if (state.connections.repos.some(repo => (!project || repoKey(repo) !== repoKey(project)) && nested(sourcePath(state.local, repo)))) {
    return '与已有源码目录重叠，请使用独立目录。'
  }
  if (state.local.trees.some(tree => normalize(path).startsWith(normalize(tree.path)) || (project && nested(tree.path)))) {
    return '不能使用已有工作树的目录。'
  }
  return ''
}

function treeKey(item: WorkItem) {
  return !isTask(item) && !mine(item) ? `${item.id}@${revision(item)}` : threadKey(item)
}

export function treeFor(state: Workspace, item: WorkItem) {
  return state.local.trees.find(tree => tree.key === treeKey(item))
}

export function provision(state: Workspace, item: WorkItem): Workspace {
  if (!item.repo || !item.namespace || treeFor(state, item)) return state
  const readOnly = !isTask(item) && (!mine(item) || identityFor(state.connections, item)?.access !== 'write')
  const project = repoKey(item)
  const session = threadKey(item)
  const source = sourcePath(state.local, item)
  const task = isTask(item) ? item : state.tasks.find(entry => entry.id === item.taskId)
  const ref = !isTask(item) && readOnly ? revision(item) : item.branch
  const category = task ? (originOf(task) === 'GitHub' ? 'issue' : 'task') : 'pr'
  const slot = `rf-${shortId(project)}-${category}-${task?.number ?? item.number}${readOnly ? `-${ref}` : ''}`
  const separator = state.local.root.startsWith('/') ? '/' : '\\'
  const path = [state.local.root, slot, directoryName(item.repo)].join(separator)
  const tree: Worktree = { key: treeKey(item), session, project, path, source, ref, readOnly, managed: true, dirty: false, unpushed: false }
  return { ...state, local: { ...state.local, trees: [tree, ...state.local.trees] } }
}

export function protection(state: Workspace, tree: Worktree) {
  if (!tree.managed) return '非托管目录'
  if (tree.dirty) return '有未提交改动'
  if (tree.unpushed) return '有未推送提交'
  const item = currentItem(state, tree.session)
  if (!item) return '缺少关联记录'
  if (tree.project !== repoKey(item)) return '仓库不匹配'
  if (tree.readOnly && tree.key !== treeKey(item)) return ''
  if (isTask(item)) return item.phase === 'question' ? '等待回答' : item.phase === 'verified' ? '待推送' : '任务未结束'
  if (item.validatingUntil || item.editingUntil || item.review?.phase === 'running') return '执行中'
  if (item.review?.phase === 'paused') return '已暂停'
  if (!tree.readOnly) return 'PR 仍打开'
  return item.review?.phase === 'complete' ? '' : '评审未完成'
}

export function releaseTrees(state: Workspace, keys: string[]): Workspace {
  const trees = state.local.trees.filter(tree => !keys.includes(tree.key) || protection(state, tree))
  return { ...state, local: { ...state.local, trees } }
}

export function initializeLocal(raw: Omit<Workspace, 'local'> & { local?: LocalWorkspace }): Workspace {
  if (raw.local) return { ...raw, local: raw.local }
  const sources = Object.fromEntries(raw.connections.repos.slice(0, 5).map(repo => [repoKey(repo), `C:\\OpenSource\\${directoryName(repo.repo)}`]))
  let state: Workspace = { ...raw, local: { root: defaultRoot, sources, trees: [], drafts: {} }, chats: { ...raw.chats } }
  for (const item of workItems(state)) {
    const task = isTask(item)
    const run = task ? item.work : item.review
    const started = run && ['running', 'paused', 'complete'].includes(run.phase)
    const coded = task ? item.phase !== 'ready' : mine(item) && item.threads.some(thread => thread.outcome === 'fixed')
    if (started || coded) state = provision(state, item)
    const key = threadKey(item)
    if (item.id !== key && state.chats[item.id]?.length) {
      state.chats[key] = [...state.chats[key] ?? [], ...state.chats[item.id]].sort((left, right) => left.time - right.time)
      delete state.chats[item.id]
    }
    if (state.chats[key]?.length) continue
    const question = task ? item.phase === 'routing' ? '这个任务应该在哪个仓库实现？' : item.question : item.threads.find(thread => thread.decision === 'confirm' && thread.outcome === 'pending')?.text
    const text = question ?? run?.result ?? (started ? run.reason : task && item.prId ? '任务已关联 PR，后续评审和改动会沿用这个会话。' : coded ? '已验证评审评论并处理可自动修复的建议。' : '')
    if (text) state.chats[key] = [{ author: 'codex', text, time: item.updated, revision: task ? undefined : revision(item) }]
  }
  return state
}

function append(state: Workspace, item: WorkItem, message: Message) {
  const key = threadKey(item)
  return { ...state, chats: { ...state.chats, [key]: [...state.chats[key] ?? [], message] } }
}

export function trackWork(before: Workspace, next: Workspace): Workspace {
  if (before === next || before.activity === next.activity) return next
  let state = next
  const events = next.activity.filter(entry => !before.activity.includes(entry)).reverse()
  for (const event of events) {
    const item = workItems(state).find(entry => entry.id === event.target)
    if (!item) continue
    const task = isTask(item)
    const run = task ? item.work : item.review
    const fixing = !task && mine(item) && (item.validatingUntil || item.editingUntil || item.buildFinish && item.threads.some(thread => thread.outcome === 'fixed'))
    if (run?.phase === 'running' || fixing || task && item.phase === 'question') state = provision(state, item)
    if (task && (item.phase === 'routing' || item.phase === 'question')) {
      const text = item.phase === 'routing' ? '这个任务应该在哪个仓库实现？' : item.question
      if (text && !state.chats[threadKey(item)]?.some(message => message.text === text)) {
        state = append(state, item, { author: 'codex', time: event.time, text })
      }
    }
    if (!state.chats[threadKey(item)]?.length && !treeFor(state, item) && !fixing) continue
    const recent = state.chats[threadKey(item)]?.at(-1)
    if (recent && recent.time === event.time && recent.author === 'codex') continue
    const result = event.tab === 'review' && run?.phase === 'complete' ? run.result : undefined
    state = append(state, item, { author: result ? 'codex' : 'event', time: event.time, text: result ?? event.text, revision: task ? undefined : revision(item) })
  }
  return state
}

export function taskBySession(state: Workspace, item: WorkItem): Task | undefined {
  return state.tasks.find(task => task.id === threadKey(item))
}
