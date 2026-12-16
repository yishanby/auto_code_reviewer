import {
  beginTask, identityFor, originOf, replacePr, replaceTask, repoKey, withChat,
  type Repository, type Task, type Workspace,
} from './domain'

export const assignmentLabels = {
  pr: '关联 PR', branch: '关联分支', rule: 'Area Path 规则', issue: 'Issue 所在仓库', answer: '你已确认',
}

function findTarget(state: Workspace, task: Task): { repo: Repository; method: NonNullable<Task['assignedBy']> } | undefined {
  const linked = state.prs.filter(pr => pr.id === task.prId || pr.taskId === task.id)
  if (linked.length > 1) return
  if (linked.length === 1) return { repo: linked[0], method: 'pr' }
  const github = originOf(task) === 'GitHub'
  const key = task.branchRepo || (github ? repoKey(task) : state.rules.routes[task.areaPath ?? ''])
  const repo = state.connections.repos.find(entry => repoKey(entry) === key)
  if (repo) return { repo, method: task.branchRepo ? 'branch' : github ? 'issue' : 'rule' }
}

function bind(state: Workspace, task: Task, repo: Repository, method: Task['assignedBy'], now: number): Task {
  const matched: Task = { ...task, repo: repo.repo, namespace: repo.namespace, provider: repo.provider, assignedBy: method, phase: 'ready', updated: now }
  const writable = identityFor(state.connections, repo)?.access === 'write'
  return writable && state.rules.implement ? beginTask(matched, now) : matched
}

export function routeTask(state: Workspace, task: Task, now: number): Workspace {
  if (state.tasks.some(existing => existing.id === task.id)) return state
  const target = findTarget(state, task)
  if (!target) {
    const waiting: Task = { ...task, namespace: '', repo: '', phase: 'routing', work: undefined, updated: now }
    return replaceTask(state, waiting, '无法确定目标仓库，等待你回答', now)
  }
  if (target.method === 'pr') {
    const pr = state.prs.find(entry => entry.id === task.prId || entry.taskId === task.id)!
    const linked: Task = { ...task, provider: pr.provider, namespace: pr.namespace, repo: pr.repo, branch: pr.branch, phase: 'linked', prId: pr.id, assignedBy: 'pr', updated: now }
    const next = replacePr(state, { ...pr, taskId: task.id })
    const chats = { ...next.chats }
    if (chats[pr.id]) {
      chats[task.id] = chats[pr.id]
      delete chats[pr.id]
    }
    const trees = next.local.trees.map(tree => tree.session === pr.id ? { ...tree, key: task.id, session: task.id } : tree)
    return replaceTask({ ...next, chats, local: { ...next.local, trees } }, linked, `已沿用关联 PR #${pr.number}`, now)
  }
  const next = bind(state, task, target.repo, target.method, now)
  const reason = next.phase === 'ready' ? '等待自动实现条件' : next.phase === 'question' ? '等待需求确认' : 'Codex 已开始实现'
  return replaceTask(state, next, `${assignmentLabels[target.method]}匹配 ${next.repo} · ${reason}`, now)
}

export function changeRoute(state: Workspace, area: string, key: string, now: number): Workspace {
  const routes = { ...state.rules.routes, [area]: key }
  let next = { ...state, rules: { ...state.rules, routes } }
  const target = state.connections.repos.find(repo => repoKey(repo) === key)
  if (!target) return next
  for (const task of state.tasks) {
    if (task.phase !== 'routing' || task.areaPath !== area) continue
    next = replaceTask(next, bind(next, task, target, 'rule', now), `根据区域映射关联 ${target.repo}`, now)
  }
  return next
}

export function answerTarget(state: Workspace, taskId: string, key: string, remember: boolean, now: number): Workspace {
  const task = state.tasks.find(entry => entry.id === taskId && entry.phase === 'routing')
  const repo = state.connections.repos.find(entry => repoKey(entry) === key)
  if (!task || !repo || identityFor(state.connections, repo)?.access !== 'write') return state
  const assigned = bind(state, task, repo, 'answer', now)
  const next = replaceTask(state, assigned, `已确认目标仓库 ${repo.repo}`, now)
  const answered = withChat(next, task.id,
    { author: 'you', text: `在 ${repo.namespace}/${repo.repo} 实现。`, time: now },
    { author: 'codex', text: assigned.phase === 'ready' ? '已记录目标仓库，等待自动实现规则和可写身份就绪。' : '已关联目标仓库，使用独立工作树继续处理。', time: now },
  )
  return remember && task.areaPath ? changeRoute(answered, task.areaPath, key, now) : answered
}
