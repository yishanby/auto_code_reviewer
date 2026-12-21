import type { Reviewer, ReviewPass, ReviewReport } from './review'

export type Platform = 'local' | 'github' | 'azure'
export type Mode = 'review' | 'comment' | 'edit' | 'publish'
export type Verification = 'none' | 'auto' | 'node' | 'npm' | 'pytest' | 'dotnet' | 'cargo'
export type Kind = 'mine' | 'review' | 'task' | 'issue'
export type JobKind = 'review' | 'validate' | 'implement' | 'edit' | 'answer' | 'chat' | 'publish'
export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'superseded' | 'cancelled'
export type State = 'idle' | 'queued' | 'running' | 'waiting' | 'done' | 'draft' | 'ignored' | 'failed' | 'linked' | 'local' | 'closed'
export type Build = 'passed' | 'failed' | 'running' | 'none'

export interface ReviewRule {
  project: string
  author: string
  account?: string
  enabled: boolean
  passes?: ReviewPass[]
}

export type ReviewRuleAction = 'enable' | 'disable' | 'delete' | 'configure'

export function updateReviewRules(rules: ReviewRule[], project: string, author: string, action: ReviewRuleAction, passes?: ReviewPass[]) {
  const index = rules.findIndex(rule => rule.project === project && rule.author === author)
  if (index < 0) return action === 'enable' ? [...rules, { project, author, enabled: true, passes }] : rules
  if (action === 'delete') return rules.filter((_, position) => position !== index)
  const existing = rules[index]
  const enabled = action === 'configure' ? existing.enabled : action === 'enable'
  const plan = action === 'configure' || action === 'enable' && passes ? passes : existing.passes
  if (existing.enabled === enabled && JSON.stringify(existing.passes) === JSON.stringify(plan)) return rules
  return rules.map((rule, position) => position === index ? { ...rule, enabled, passes: plan } : rule)
}

export interface Settings {
  root: string
  interval: number
  reviewRules: ReviewRule[]
  onlyAutoReviews?: boolean
  autoReviewLocal: boolean
  autoValidate: boolean
  autoFix: boolean
  autoReply: boolean
  pullTasks: boolean
  pullIssues: boolean
  autoImplement: boolean
  routes: Record<string, string>
  githubIdentity: string
  azureIdentity: string
}

export interface ProjectInput {
  platform: Platform
  slug: string
  path: string
  identity: string
  reviewEnabled?: boolean
  manageEnabled?: boolean
  reviewMode?: 'review' | 'comment'
  mode: Mode
  test: Verification
  enabled: boolean
  base: string
  head: string
  user: string
}

export interface GitHubAccounts {
  accounts: { login: string; provider: 'gh' | 'gcm'; reference: string }[]
  warnings: string[]
}

export interface Project extends ProjectInput {
  id: string
  ownership?: { alias: string; viewer: string; repository: string }
  branch?: string
  remoteId?: string
  projectGuid?: string
  account?: string
  viewer?: string
  lastSync?: number
  syncError?: string
  sample?: boolean
}

export interface Check { name: string; status: Build; url?: string; detail?: string }
export interface DiffPreview { kind: 'review' | 'changes'; files: string[]; patch: string; truncated: boolean }
export interface Comment {
  id: string
  thread: string
  author: string
  body: string
  location: string
  updated: number
  incoming: boolean
  resolved: boolean
  link?: string
  decision?: 'fix' | 'reply' | 'ask' | 'ignore'
  reason?: string
  reply?: string
  published?: boolean
  applied?: boolean
  deferred?: boolean
}

export interface Finding {
  file: string
  line: number
  priority: 'P1' | 'P2' | 'P3'
  text: string
  reviewers?: Reviewer[]
}

export interface WorkItem {
  id: string
  session: string
  kind: Kind
  platform: Platform
  origin: string
  project: string
  number: number
  title: string
  description: string
  url?: string
  author: string
  authorId?: string
  authorAccount?: string
  createdAt?: number
  lastCommitAt?: number
  updated: number
  source: string
  target: string
  head: string
  base: string
  draft?: boolean
  fork?: boolean
  conflict?: boolean
  files?: number
  added?: number
  removed?: number
  checks: Check[]
  detailsDeferred?: boolean
  approvals: string[]
  myApproval?: 'approved' | 'previous' | 'pending' | 'changes' | 'unknown'
  requested: string[]
  comments: Comment[]
  area?: string
  linked?: string
  linkedBranch?: string
  linkedRepo?: string
  linkedNumber?: number
  matchedBy?: string
  priority?: number
  state: State
  note: string
  question?: string
  choices?: string[]
  reviewed?: string
  reviewRound?: number
  reviewReports?: ReviewReport[]
  summary?: string
  findings?: Finding[]
  lastJob?: string
  checkResult?: string
  closed?: boolean
  reviewToken?: string
  branchHint?: string
  fixToken?: string
}

export interface Message {
  id: number
  session: string
  role: 'user' | 'codex' | 'event'
  text: string
  time: number
  ref?: string
}

export interface LocalConversation {
  thread: string
  name: string
  cwd: string
  updated: number
  branch: string
  busy: boolean
}

export interface ConversationLink {
  id: string
  machine?: string
  item: string
  project: string
  thread: string
  name: string
  cwd: string
  branch: string
}

export interface TaskRun {
  id: string
  kind: JobKind
  item: string
  itemKind?: Kind
  ownershipRevision?: string
  session: string
  head: string
  input: string
  state: JobState
  stage: string
  created: number
  started?: number
  finished?: number
  error?: string
  thread?: string
  automatic?: boolean
  localOnly?: boolean
  resultMessageId?: number
  focusComment?: { id: string; version: string }
}

export interface Checkout {
  id: string
  session: string
  project: string
  item: string
  root: string
  source: string
  path: string
  sha: string
  branch: string
  readOnly: boolean
  created: number
  lastUsed?: number
  changed: boolean
  pushed?: string
  blocked?: string
  changeHash?: string
}

export interface Diagnostics {
  codex: string
  claude?: string
  git: string
  database: string
  githubHook: boolean
  azureHook: boolean
  identities: string[]
  syncing: string[]
  nextSync?: number
}

export interface Snapshot {
  version: number
  settings: Settings
  projects: Project[]
  items: WorkItem[]
  jobs: TaskRun[]
  messages: Message[]
  trees: Checkout[]
  conversations: ConversationLink[]
  diagnostics: Diagnostics
}

export const isWork = (item: WorkItem) => item.kind === 'issue' || item.kind === 'task'
export const platformName: Record<Platform, string> = { github: 'GitHub', azure: 'Azure DevOps', local: '本地 Git' }
export const modeName: Record<Mode, string> = { review: '只读评审', comment: '仅发布评论', edit: '本地修改', publish: '自动发布' }
export const canEdit = (mode?: Mode) => mode === 'edit' || mode === 'publish'
export const canComment = (mode?: Mode) => mode === 'comment' || mode === 'publish'

// Existing connections predate the two PR workflows and allowed both.
export function allowsWorkflow(project: ProjectInput, kind: Kind) {
  if (project.platform === 'local') return true
  if (kind === 'review') return project.reviewEnabled !== false
  if (kind === 'mine') return project.manageEnabled !== false
  return true
}

export function canReviewComment(project?: ProjectInput) {
  return !!project && project.platform !== 'local' && allowsWorkflow(project, 'review') && canComment(project.reviewMode ?? project.mode)
}

export const checkNames: Record<Verification, string> = {
  none: '仅检查差异', auto: '自动检测（按改动子项目）', node: 'node --test', npm: 'npm test',
  pytest: 'python -m pytest', dotnet: 'dotnet test --no-restore', cargo: 'cargo test --locked',
}
export const jobNames: Record<JobKind, string> = { review: '代码评审', validate: '验证评论', implement: '实现任务', edit: '修改代码', answer: '继续处理', chat: '对话', publish: '验证并推送' }
export const label = (item: WorkItem) => item.kind === 'issue' ? `GitHub Issue #${item.number}` : item.kind === 'task' ? `${item.platform === 'local' ? '本地任务' : 'ADO Task'} #${item.number}` : item.platform === 'local' ? '本地评审' : `PR #${item.number}`

export function buildStatus(checks: Check[]): Build {
  for (const status of ['failed', 'running', 'passed'] as const) if (checks.some(check => check.status === status)) return status
  return 'none'
}

export function reviewToken(item: WorkItem) {
  return item.platform === 'local' && item.reviewToken ? item.reviewToken : `${item.head}:${item.target}`
}

export function reviewAuthorKey(item: WorkItem) {
  if (item.kind !== 'review' || item.platform === 'local') return ''
  const account = (item.authorId || (item.platform === 'github' ? item.author : '')).trim().toLowerCase()
  return account && account !== 'unknown' ? `${item.platform}:${account}` : ''
}

export function reviewAuthors(items: WorkItem[], byProject = false) {
  const authors = new Map<string, WorkItem>()
  for (const item of items) {
    const author = reviewAuthorKey(item)
    if (!author) continue
    const key = byProject ? `${item.project}:${author}` : author
    const current = authors.get(key)
    if (!current || current.closed && !item.closed || !!current.closed === !!item.closed && current.updated < item.updated) authors.set(key, item)
  }
  return authors
}

export function activeReviewRule(item: WorkItem, settings: Settings) {
  const author = reviewAuthorKey(item)
  return author ? settings.reviewRules.find(rule => rule.enabled && rule.project === item.project && rule.author === author) : undefined
}

export function autoReviews(item: WorkItem, settings: Settings) {
  if (item.kind !== 'review') return false
  return item.platform === 'local' ? settings.autoReviewLocal : !!activeReviewRule(item, settings)
}

export const reviewWindowDays = 14

export function recentReviewActivity(item: WorkItem, now = Date.now()) {
  const cutoff = now - reviewWindowDays * 86400000
  return [item.createdAt, item.lastCommitAt].some(time => time !== undefined && time > 0 && time >= cutoff && time <= now)
}

export function visibleInReviewList(item: WorkItem, settings: Settings, now = Date.now()) {
  if (item.kind !== 'review' || !settings.onlyAutoReviews) return true
  return !item.closed && !item.draft && autoReviews(item, settings) && (item.platform === 'local' || recentReviewActivity(item, now))
}

export function reviewBlocker(item: WorkItem) {
  if (item.closed) return '工作项已关闭'
  if (item.draft) return '草稿，转为可评审后再处理'
  if (!item.head || !item.base) return '等待平台提供分支提交信息'
  if (item.platform === 'local' && !item.files) return '没有可评审的代码变更'
  return ''
}

export const reviewBatchLimit = 100

export function manualReviewReason(item: WorkItem, project?: Project) {
  if (item.kind !== 'review' || !project?.enabled || project.id !== item.project) return '请选择已启用仓库中的他人 PR 或本地变更。'
  if (!allowsWorkflow(project, item.kind)) return '此仓库未开启「评审他人的 PR」。'
  if (['running', 'queued', 'waiting'].includes(item.state)) return '当前版本正在处理或等待你回答。'
  return reviewBlocker(item)
}

export function reviewRequest(item: WorkItem) {
  return { item: item.id, token: reviewToken(item), previous: item.lastJob || '' }
}

export interface ReviewBatchResult {
  queued: number
  skipped: { item: string; reason: string }[]
}

export function currentReview(item: WorkItem) {
  return item.kind === 'review' && !item.draft && !item.closed && !item.question && item.state === 'done' &&
    item.reviewed === reviewToken(item) && Array.isArray(item.findings) &&
    (!item.reviewReports || item.reviewReports.length > 0 && item.reviewReports.every(report => report.state === 'done'))
}

export function noFindings(item: WorkItem) {
  return currentReview(item) && item.findings?.length === 0 && !item.reviewReports?.some(report => report.count > 0)
}

export function needsApproval(item: WorkItem) {
  return noFindings(item) && item.platform !== 'local' && (item.myApproval === 'pending' || item.myApproval === 'previous' || item.myApproval === 'changes')
}

export function batchApprovalBlocker(item: WorkItem, project: Project | undefined, settings: Settings) {
  if (!needsApproval(item) || !item.lastJob) return '仅支持已完成当前版本评审、无发现且待我批准的 PR。'
  if (!project?.enabled || project.id !== item.project || project.platform !== item.platform || !canReviewComment(project)) return '仓库未启用或未授权远端操作。'
  if (!visibleInReviewList(item, settings)) return '已不在当前评审范围。'
  return ''
}

export interface ApprovalPrompt {
  ticket: string
  item: string
  head: string
  job?: string
  actor: string
  expires: number
}
