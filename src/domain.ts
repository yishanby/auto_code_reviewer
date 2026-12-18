import type { LocalWorkspace } from './local'
import type { ReviewRule } from '../shared/model'
import type { ReviewPass } from '../shared/review'

export type Provider = 'GitHub' | 'Azure DevOps'
export type Build = 'passed' | 'failed' | 'running' | 'none'
export type Phase = 'running' | 'paused' | 'complete' | 'skipped' | 'waiting'
export type DetailTab = 'comments' | 'checks' | 'approvals' | 'review' | 'task'
export type Person = 'you' | 'olivia' | 'alex' | 'maya' | 'daniel' | 'sophie' | 'ryan' | 'zoe' | 'guest'

export const people: Record<Person, { name: string; photo?: string }> = {
  you: { name: 'Ethan Zhang', photo: '1492562080023-ab3db95bfbce' },
  olivia: { name: 'Olivia Liu', photo: '1494790108377-be9c29b29330' },
  alex: { name: 'Alex Chen', photo: '1500648767791-00dcc994a43e' },
  maya: { name: 'Maya Williams', photo: '1531123897727-8f129e1688ce' },
  daniel: { name: 'Daniel Wu', photo: '1506794778202-cad84cf45f1d' },
  sophie: { name: 'Sophie Kim', photo: '1438761681033-6461ffad8d80' },
  ryan: { name: 'Ryan Lee', photo: '1535713875002-d1d0cf377fde' },
  zoe: { name: 'Zoe Lin', photo: '1534528741775-53994a69daeb' },
  guest: { name: '外部创建人' },
}

export const creators = (Object.keys(people) as Person[]).filter(id => id !== 'you' && id !== 'guest')

export type Decision = 'fix' | 'reply' | 'confirm'
export type Outcome = 'pending' | 'fixed' | 'replied' | 'resolved'

export interface Thread {
  id: string
  author: Person | 'codex'
  file: string
  text: string
  time: number
  outcome: Outcome
  checked?: boolean
  decision?: Decision
  reason?: string
  suggestedReply?: string
  diff?: [string, string]
  replies?: { text: string; auto: boolean; time: number }[]
}

export interface Review {
  automatic?: boolean
  passes?: ReviewPass[]
  phase: Phase
  elapsed: number
  duration: number
  started: number
  reason: string
  result?: string
}

export interface Repository {
  repo: string
  namespace: string
  provider: Provider
}

export interface PullRequest extends Repository {
  id: string
  number: number
  url?: string
  title: string
  author: Person
  updated: number
  branch: string
  added: number
  removed: number
  files: number
  build: Build
  buildFinish?: number
  failure?: string
  failureAt?: 'build' | 'test'
  approved: Person[]
  requested: Person[]
  draft?: boolean
  conflict?: boolean
  threads: Thread[]
  review?: Review
  validatingUntil?: number
  taskId?: string
  revision?: number
  editingUntil?: number
}

export type TaskPhase = 'routing' | 'ready' | 'question' | 'implementing' | 'paused' | 'verified' | 'linked'

export interface Task extends Repository {
  id: string
  origin?: Provider
  originPath?: string
  areaPath?: string
  branchRepo?: string
  assignedBy?: 'issue' | 'pr' | 'branch' | 'rule' | 'answer'
  url?: string
  number: number
  title: string
  priority: 1 | 2 | 3
  updated: number
  phase: TaskPhase
  summary: string
  criteria: string[]
  question?: string
  choices?: string[]
  answer?: string
  file: string
  diff: [string, string]
  branch: string
  work?: Review
  prId?: string
}

export type WorkItem = PullRequest | Task
export const isTask = (item: WorkItem): item is Task => 'phase' in item
export const originOf = (item: WorkItem): Provider => isTask(item) ? item.origin ?? 'Azure DevOps' : item.provider
export const itemLabel = (item: WorkItem) => isTask(item) ? originOf(item) === 'GitHub' ? 'GitHub Issue' : 'ADO Task' : 'PR'
export const sourceOf = (task: Task) => task.originPath ?? (originOf(task) === 'GitHub' ? `${task.namespace}/${task.repo}` : task.areaPath ?? 'orbit/Platform')

export interface Message {
  author: 'you' | 'codex' | 'event'
  text: string
  time: number
  revision?: string
}

export interface Rules {
  sources: Record<Provider, boolean>
  reviewRules: ReviewRule[]
  autoValidate: boolean
  autoFix: boolean
  autoReply: boolean
  pullTasks: boolean
  pullIssues: boolean
  routes: Record<string, string>
  implement: boolean
}

export interface Activity {
  time: number
  target: string
  text: string
  tab: DetailTab
}

export interface Workspace {
  local: LocalWorkspace
  prs: PullRequest[]
  tasks: Task[]
  chats: Record<string, Message[]>
  rules: Rules
  connections: Connections
  activity: Activity[]
  lastRead: number
}

export const providers: Provider[] = ['GitHub', 'Azure DevOps']
export type Access = 'read' | 'comment' | 'write'
export const accessLabel: Record<Access, string> = { read: '只读', comment: '可评论', write: '可读写' }

export interface Identity {
  id: string
  label: string
  provider: Provider
  access: Access
}

export interface Connections {
  identities: Identity[]
  defaults: Record<Provider, string>
  overrides: Record<string, string>
  repos: Repository[]
}

export function repoKey(repo: Repository) {
  const source = repo.provider === 'GitHub' ? 'gh' : 'ado'
  return `${source}:${repo.namespace.toLowerCase()}/${repo.repo.toLowerCase()}`
}

export function defaultIdentity(connections: Connections, provider: Provider) {
  return connections.identities.find(account => account.provider === provider && account.id === connections.defaults[provider])
}

export function identityFor(connections: Connections, repo: Repository) {
  if (!repo.repo || !repo.namespace) return
  const assigned = connections.overrides[repoKey(repo)] || connections.defaults[repo.provider]
  return connections.identities.find(account => account.provider === repo.provider && account.id === assigned)
}

export function sourceStatus(state: Workspace, provider: Provider) {
  if (!state.rules.sources[provider]) return '已暂停'
  if (defaultIdentity(state.connections, provider)) return '监听中'
  return state.connections.repos.some(repo => repo.provider === provider && identityFor(state.connections, repo)) ? '仅指定仓库' : '未连接'
}

export function withConnections(state: Workspace, connections: Connections, now: number) {
  let updated = { ...state, connections }
  for (const pr of state.prs) {
    const before = identityFor(state.connections, pr)
    const after = identityFor(connections, pr)
    if (before?.id === after?.id) continue
    if (pr.review?.phase === 'running') {
      const reason = after ? '新身份已就绪，自动继续评审' : '缺少可用的读取身份，已暂停评审'
      const review: Review = { ...pr.review, elapsed: elapsed(pr.review, now), started: now, phase: after ? 'running' : 'paused', reason }
      updated = replacePr(updated, { ...pr, review }, activityFor(pr, reason, 'review', now))
    } else if (pr.validatingUntil || pr.editingUntil) {
      updated = replacePr(updated, { ...pr, validatingUntil: undefined, editingUntil: undefined }, activityFor(pr, '身份变更，已停止自动处理', 'comments', now))
    } else if (pr.review?.phase === 'paused' && after?.id) {
      const review = { ...pr.review, phase: 'running' as const, started: now, reason: '访问身份已就绪，自动恢复评审' }
      updated = replacePr(updated, { ...pr, review }, activityFor(pr, review.reason, 'review', now))
    }
  }
  for (const task of state.tasks) {
    const identity = identityFor(connections, task)
    if (identityFor(state.connections, task)?.id === identity?.id) continue
    if (identity?.access === 'write' && state.rules.implement && (task.phase === 'ready' || task.phase === 'paused')) {
      updated = replaceTask(updated, beginTask(task, now), '访问身份已就绪，自动恢复实现', now)
      continue
    }
    if (task.work?.phase !== 'running' || identity?.access === 'write') continue
    const work: Review = { ...task.work, phase: 'paused', elapsed: elapsed(task.work, now), reason: '等待可写的仓库身份' }
    updated = replaceTask(updated, { ...task, phase: 'paused', work }, '身份变更，已暂停实现', now)
  }
  return updated
}

export const buildLabels: Record<Build, string> = {
  passed: '通过', failed: '失败', running: '构建中', none: '未运行',
}

export type Tone = 'orange' | 'green' | 'purple' | 'blue' | 'gray' | 'red'
export interface Status { label: string; tone: Tone }

const reviewStates: Record<Phase, Status> = {
  running: { label: '评审中', tone: 'purple' },
  paused: { label: '已暂停', tone: 'orange' },
  complete: { label: '已评审', tone: 'green' },
  waiting: { label: '待评审', tone: 'orange' },
  skipped: { label: '已跳过', tone: 'gray' },
}

export const pending = (pr: PullRequest) => pr.threads.filter(thread => thread.outcome === 'pending')
export const mine = (pr: PullRequest) => pr.author === 'you'

const taskStates: Record<TaskPhase, Status> = {
  routing: { label: '待关联', tone: 'orange' },
  ready: { label: '待实现', tone: 'blue' },
  question: { label: '待确认', tone: 'orange' },
  implementing: { label: '实现中', tone: 'purple' },
  paused: { label: '已暂停', tone: 'orange' },
  verified: { label: '等待推送', tone: 'orange' },
  linked: { label: '已建 PR', tone: 'green' },
}

export function statusOf(pr: WorkItem): Status {
  if (isTask(pr)) return taskStates[pr.phase]
  if (pr.review?.phase === 'complete' && pr.author !== 'guest') {
    const count = pending(pr).length
    return count ? { label: `${count} 条建议`, tone: 'orange' } : { label: 'No findings', tone: 'green' }
  }
  if (pr.review) return reviewStates[pr.review.phase]
  if (pr.draft) return { label: '草稿', tone: 'gray' }
  if (pr.conflict) return { label: '有冲突', tone: 'red' }
  if (pr.validatingUntil || pr.editingUntil) return { label: '处理中', tone: 'purple' }
  if (pending(pr).some(thread => thread.decision === 'confirm')) return { label: '待确认', tone: 'orange' }
  if (pending(pr).length) return { label: '有建议', tone: 'blue' }
  if (pr.build === 'failed') return { label: '检查失败', tone: 'red' }
  if (pr.approved.length && !pr.requested.length) return { label: '已批准', tone: 'green' }
  if (pr.approved.length || pr.threads.length) return { label: '评审中', tone: 'purple' }
  return { label: '待评审', tone: 'blue' }
}

export function needsAttention(pr: WorkItem) {
  return isTask(pr) ? pr.phase === 'question' || pr.phase === 'routing' : mine(pr) && pending(pr).some(thread => thread.decision === 'confirm')
}

export function needsVote(pr: PullRequest) {
  return !mine(pr) && !pr.draft && pr.author !== 'guest' && pr.review?.phase === 'complete' && !pr.approved.includes('you') && !pending(pr).length
}

export function elapsed(review: Review, now: number) {
  const running = review.phase === 'running' ? Math.max(0, now - review.started) : 0
  return Math.min(review.duration, review.elapsed + running)
}

export function progress(review: Review, now: number) {
  return Math.floor(100 * elapsed(review, now) / review.duration)
}

export function stage(percent: number) {
  if (percent < 15) return '读取 PR 与变更文件'
  if (percent < 80) return '分析代码变更'
  if (percent < 94) return '核对测试覆盖'
  return percent < 100 ? '整理评审意见' : '评审完成'
}

export function durationText(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000)
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':')
}

export function timeAgo(time: number, now: number) {
  const minutes = Math.floor((now - time) / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / 1440)} 天前`
}

export function newReview(phase: Phase, now: number, reason: string, passes?: ReviewPass[]): Review {
  return { phase, elapsed: 0, duration: 22000, started: now, reason, passes }
}

export function demoReviewRule(pr: PullRequest, rules: Rules) {
  return mine(pr) ? undefined : rules.reviewRules.find(rule => rule.enabled && rule.project === repoKey(pr) && rule.author === pr.author)
}

export function reviewDecision(pr: PullRequest, rules: Rules, now: number): Review {
  if (pr.draft) return newReview('skipped', now, '草稿 PR，转为可评审后再检查')
  const rule = demoReviewRule(pr, rules)
  if (!rule) return newReview('skipped', now, '该仓库未开启此作者的自动评审')
  return { ...newReview('running', now, '检测到新的代码变更，符合自动评审规则', rule.passes), automatic: true }
}

export function autoAction(thread: Thread, rules: Rules, access?: Access) {
  if (!rules.autoValidate || thread.outcome !== 'pending' || !access || access === 'read') return
  if (thread.decision === 'fix' && rules.autoFix && access === 'write') return 'fixed'
  if (thread.decision === 'reply' && rules.autoReply) return 'replied'
}

export function buildChanges(now: number) {
  return { build: 'running' as const, buildFinish: now + 8500, failure: undefined, failureAt: undefined, revision: now }
}

export function resolveThread(thread: Thread, outcome: Outcome, now: number, message?: string, auto = false): Thread {
  const replies = message ? [...thread.replies ?? [], { text: message, time: now, auto }] : thread.replies
  return { ...thread, outcome, replies }
}

export function processComments(pr: PullRequest, rules: Rules, access: Access, now: number): PullRequest {
  let changedCode = false
  const threads = pr.threads.map(thread => {
    if (thread.outcome !== 'pending') return thread
    const checked = { ...thread, checked: true }
    const action = autoAction(thread, rules, access)
    if (action === 'fixed') changedCode = true
    return action ? resolveThread(checked, action, now, thread.suggestedReply, true) : checked
  })
  const build = changedCode ? buildChanges(now) : {}
  return { ...pr, ...build, threads, validatingUntil: undefined, updated: now }
}

export function activityFor(item: WorkItem, text: string, tab: DetailTab, time: number): Activity {
  return { target: item.id, text, tab, time }
}

export function replacePr(state: Workspace, pr: PullRequest, ...events: Activity[]): Workspace {
  const exists = state.prs.some(item => item.id === pr.id)
  const prs = exists ? state.prs.map(item => item.id === pr.id ? pr : item) : [pr, ...state.prs]
  return { ...state, prs, activity: [...events, ...state.activity].slice(0, 100) }
}

export function replaceTask(state: Workspace, task: Task, message: string, now: number): Workspace {
  const exists = state.tasks.some(item => item.id === task.id)
  const tasks = exists ? state.tasks.map(item => item.id === task.id ? task : item) : [task, ...state.tasks]
  return { ...state, tasks, activity: [activityFor(task, message, 'task', now), ...state.activity].slice(0, 100) }
}

export function beginTask(task: Task, now: number, answer?: string): Task {
  if (!task.namespace || !task.repo) return { ...task, phase: 'routing', work: undefined }
  if (task.phase === 'paused' && task.work) {
    return { ...task, updated: now, phase: 'implementing', work: { ...task.work, phase: 'running', started: now, reason: '继续实现' } }
  }
  if (task.question && !answer) return { ...task, phase: 'question', updated: now }
  return { ...task, answer, phase: 'implementing', updated: now, work: newReview('running', now, '已确认需求，开始实现') }
}

export function implementationStage(percent: number) {
  if (percent < 15) return '理解任务与验收条件'
  if (percent < 75) return '实现代码变更'
  return percent < 100 ? '运行相关测试' : '实现与验证完成'
}

export function withChat(state: Workspace, id: string, ...messages: Message[]): Workspace {
  const key = state.prs.find(pr => pr.id === id)?.taskId ?? id
  return { ...state, chats: { ...state.chats, [key]: [...state.chats[key] ?? [], ...messages] } }
}

export function makePr(repository: Repository, number: number, title: string, author: Person, updated: number, extra?: Partial<PullRequest>): PullRequest {
  return {
    provider: repository.provider, namespace: repository.namespace, repo: repository.repo,
    id: `${repoKey(repository)}:${number}`, number, title, author, updated,
    branch: `feature/pr-${number}`, files: 8, added: 126, removed: 34,
    build: 'passed', approved: [], requested: [], threads: [], ...extra,
  }
}

export function nextPrNumber(state: Workspace, repo: Repository) {
  const key = repoKey(repo)
  const prs = state.prs.filter(item => repoKey(item) === key)
  const issues = state.tasks.filter(item => originOf(item) === 'GitHub' && repoKey(item) === key)
  return Math.max(100, ...[...prs, ...issues].map(item => item.number)) + 1
}

function publishTask(state: Workspace, task: Task, now: number): Workspace {
  if (identityFor(state.connections, task)?.access !== 'write') return state
  const prior = state.prs.find(pr => pr.taskId === task.id || pr.id === task.prId)
  const number = nextPrNumber(state, task)
  const pr = prior ? { ...prior, ...buildChanges(now), updated: now, taskId: task.id }
    : makePr(task, number, `${task.branch.split('/')[0]}: ${task.title}`, 'you', now, {
      branch: task.branch, files: 4, added: 54, removed: 9, taskId: task.id, requested: ['alex'], ...buildChanges(now),
    })
  const linked = replaceTask(state, { ...task, phase: 'linked', updated: now, prId: pr.id }, `已关联 PR #${pr.number}`, now)
  const result = `已自动${prior ? '更新' : '创建'} PR #${pr.number}，正在等待构建结果。`
  const updated = replacePr(linked, pr, activityFor(pr, `${itemLabel(task)} #${task.number} · ${result}`, 'checks', now))
  return withChat(updated, task.id, { author: 'codex', text: `已更新 ${task.file} 并通过相关测试。${result}`, time: now })
}

function finishReview(pr: PullRequest, now: number): PullRequest {
  if (!pr.review) return pr
  const findings = pending(pr).length
  const result = pr.author === 'guest' ? '演示流程已完成。未读取远端代码，不能据此判断实际变更。'
    : findings ? `还有 ${findings} 条评审意见未解决，建议确认后再合并。`
    : pr.build === 'failed' ? '构建未通过，建议查看失败的检查后再合并。'
    : '已检查本次变更，未发现阻塞问题。'
  return { ...pr, updated: now, review: { ...pr.review, phase: 'complete', elapsed: pr.review.duration, result } }
}

export function advance(state: Workspace, now: number) {
  let updated = state
  for (const item of state.prs) {
    let pr = item
    const events: Activity[] = []
    if (pr.review?.phase === 'running' && progress(pr.review, now) === 100) {
      pr = finishReview(pr, now)
      events.push(activityFor(pr, 'Codex 完成评审', 'review', now))
    }
    if (pr.validatingUntil && pr.validatingUntil <= now) {
      const identity = identityFor(state.connections, pr)
      pr = identity ? processComments(pr, state.rules, identity.access, now) : { ...pr, validatingUntil: undefined }
      const changed = pr.threads.filter((thread, index) => item.threads[index].outcome !== thread.outcome)
      const fixed = changed.filter(thread => thread.outcome === 'fixed').length
      const replied = changed.length - fixed
      const result = [fixed && `已修复 ${fixed} 条`, replied && `已回复 ${replied} 条`, pending(pr).length && `待处理 ${pending(pr).length} 条`]
      events.push(activityFor(pr, `评论验证完成 · ${result.filter(Boolean).join('，')}`, 'comments', now))
    }
    if (pr.editingUntil && pr.editingUntil <= now) {
      const writable = identityFor(state.connections, pr)?.access === 'write'
      pr = { ...pr, ...(writable ? { ...buildChanges(now), conflict: false } : {}), editingUntil: undefined, updated: now }
      events.push(activityFor(pr, writable ? 'Codex 已自动更新 PR，正在验证构建' : '等待可写凭据，已保留建议', 'checks', now))
    }
    if (pr.buildFinish && pr.buildFinish <= now) {
      pr = { ...pr, updated: now, build: pr.failure ? 'failed' : 'passed', buildFinish: undefined }
      events.push(activityFor(pr, pr.failure ? '检查仍未通过，请先修复失败项' : '构建与检查全部通过', 'checks', now))
    }
    if (events.length) updated = replacePr(updated, pr, ...events)
  }
  for (const task of state.tasks) {
    const work = task.work
    if (task.phase === 'verified') {
      updated = publishTask(updated, task, now)
      continue
    }
    if (task.phase !== 'implementing' || work?.phase !== 'running' || progress(work, now) < 100) continue
    const finished: Task = { ...task, phase: 'verified', work: { ...work, elapsed: work.duration, phase: 'complete' }, updated: now }
    updated = publishTask(replaceTask(updated, finished, '实现与测试已完成', now), finished, now)
  }
  return updated
}

export function parsePrLink(input: string) {
  try {
    const url = new URL(input.trim())
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return
    const github = url.hostname === 'github.com' && url.pathname.match(/^\/([\w.-]+)\/([\w.-]+)\/pull\/([1-9]\d*)(?:\/.*)?$/)
    const azure = url.hostname === 'dev.azure.com' && url.pathname.match(/^\/([^/]+\/[^/]+)\/_git\/([^/]+)\/pullrequest\/([1-9]\d*)(?:\/.*)?$/i)
    const legacy = /^[\w-]+\.visualstudio\.com$/.test(url.hostname) && url.pathname.match(/^\/([^/]+)\/_git\/([^/]+)\/pullrequest\/([1-9]\d*)(?:\/.*)?$/i)
    const match = github || azure || legacy
    if (!match || !Number.isSafeInteger(Number(match[3]))) return
    const provider: Provider = github ? 'GitHub' : 'Azure DevOps'
    const path = github ? `/${match[1]}/${match[2]}/pull/${match[3]}` : `/${match[1]}/_git/${match[2]}/pullrequest/${match[3]}`
    const namespace = (legacy ? url.hostname.split('.')[0] + '/' : '') + decodeURIComponent(match[1])
    const repo = decodeURIComponent(match[2])
    if (namespace.split('/').length !== (github ? 1 : 2) || repo.includes('/')) return
    return { provider, namespace, repo, number: Number(match[3]), url: `${url.origin}${path}` }
  } catch {
    return
  }
}
