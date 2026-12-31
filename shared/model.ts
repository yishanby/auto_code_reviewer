import type { Reviewer, ReviewPass, ReviewReport } from './review'

export type Platform = 'local' | 'github' | 'azure'
export type Mode = 'review' | 'comment' | 'edit' | 'publish'
export type Verification = 'none' | 'auto' | 'node' | 'npm' | 'pytest' | 'dotnet' | 'cargo'
export type OcrMode = 'off' | 'flight' | 'on'
export type OcrEffort = 'low' | 'medium' | 'high'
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
  ocrMode?: OcrMode
  ocrEffort?: OcrEffort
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
export type FindingResolution = 'fixed' | 'closed' | 'wontFix' | 'byDesign' | 'resolved' | 'outdated'

export interface Comment {
  id: string
  thread: string
  author: string
  body: string
  location: string
  updated: number
  incoming: boolean
  resolved: boolean
  threadStatus?: FindingResolution | 'active' | 'pending'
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
  marker?: string
  thread?: string
  link?: string
  resolved?: boolean
  resolution?: FindingResolution
}

export interface CommitEntry {
  sha: string
  author: string
  date: number
  title: string
  iteration?: number
  url?: string
}

export interface FlightArmMetrics {
  state: 'done' | 'failed' | 'waiting'
  durationMs: number
  summary?: string
  error?: string
  findings: Finding[]
  reports?: ReviewReport[]
  priorityCounts: { P1: number; P2: number; P3: number }
  inlineMatches: number
  totalTokens?: number
  filesReviewed?: number
  coverageComplete?: boolean
}

export interface ReviewFlightEval {
  mode: 'flight'
  effort: OcrEffort
  head: string
  finished: number
  baseline: FlightArmMetrics
  ocr: FlightArmMetrics
  overlap: { shared: number; baselineOnly: number; ocrOnly: number }
}

export interface ReviewHistoryEntry {
  round: number
  token: string
  head: string
  previousHead?: string
  base: string
  finished: number
  state: 'done' | 'failed'
  note: string
  summary?: string
  findings: Finding[]
  reports?: ReviewReport[]
  published?: boolean
  automatic?: boolean
  job?: string
  engine?: 'native' | 'ocr' | 'flight'
  flightEval?: ReviewFlightEval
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
  reviewHistory?: ReviewHistoryEntry[]
  flightEval?: ReviewFlightEval
  commits?: CommitEntry[]
  commitsHead?: string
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
  ocr?: string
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

export function openFindings(item: Pick<WorkItem, 'findings'>) {
  return (item.findings ?? []).filter(finding => !finding.resolved)
}

export function resolvedFindings(item: Pick<WorkItem, 'findings'>) {
  return (item.findings ?? []).filter(finding => !!finding.resolved)
}

export function allFindingsResolved(item: WorkItem) {
  return currentReview(item) && (item.findings?.length ?? 0) > 0 && openFindings(item).length === 0
}

export function findingResolutionLabel(resolution?: FindingResolution) {
  switch (resolution) {
    case 'fixed': return 'Fixed'
    case 'closed': return 'Closed'
    case 'wontFix': return "Won't Fix"
    case 'byDesign': return 'By Design'
    case 'outdated': return 'Outdated'
    default: return 'Resolved'
  }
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

export function commitUrl(item: Pick<WorkItem, 'platform' | 'url'>, sha: string) {
  if (!item.url || !/^[0-9a-f]{40,64}$/i.test(sha)) return undefined
  if (item.platform === 'github') return item.url.replace(/\/pull\/\d+(?:\/.*)?$/i, `/commit/${sha}`)
  if (item.platform === 'azure') return item.url.replace(/\/pullrequest\/\d+(?:\/.*)?$/i, `/commit/${sha}`)
  return undefined
}

export function legacyReviewEntry(item: WorkItem, finished?: number): ReviewHistoryEntry | undefined {
  if (!item.reviewed || !Array.isArray(item.findings)) return undefined
  const existing = item.reviewHistory ?? []
  if (existing.some(entry => entry.token === item.reviewed && (!item.lastJob || entry.job === item.lastJob || !entry.job))) return undefined
  return {
    round: Math.max((existing.at(-1)?.round ?? 0) + 1, (item.reviewRound ?? 0) + 1),
    token: item.reviewed,
    head: item.head,
    base: item.base,
    finished: finished ?? item.updated ?? Date.now(),
    state: 'done',
    note: item.note || (item.findings.length ? `${item.findings.length} 条评审建议` : 'No findings'),
    summary: item.summary,
    findings: item.findings,
    reports: item.reviewReports,
    job: item.lastJob,
  }
}

export function reviewRounds(item: WorkItem, finishedFallback?: number): ReviewHistoryEntry[] {
  const history = item.reviewHistory ? [...item.reviewHistory] : []
  const legacy = legacyReviewEntry(item, finishedFallback)
  if (legacy) history.push(legacy)
  return history
}

const normalizeFindingText = (value: string) => value.toLowerCase().replace(/\s+/g, ' ').trim()
const normalizeFindingFile = (value: string) => value.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase()

function sameFinding(left: Finding, right: Finding) {
  if (normalizeFindingFile(left.file) !== normalizeFindingFile(right.file)) return false
  if (normalizeFindingText(left.text) === normalizeFindingText(right.text)) return true
  return left.priority === right.priority && Math.abs(left.line - right.line) <= 2
}

export function compareFindings(previous: Finding[], current: Finding[]) {
  const matchedPrevious = new Set<number>()
  const open: Finding[] = []
  const added: Finding[] = []
  for (const finding of current) {
    const match = previous.findIndex((prior, priorIndex) => !matchedPrevious.has(priorIndex) && sameFinding(prior, finding))
    if (match >= 0) {
      matchedPrevious.add(match)
      open.push(finding)
    } else {
      added.push(finding)
    }
  }
  const fixed = previous.filter((_, index) => !matchedPrevious.has(index))
  return { fixed, open, added }
}

export interface FlightAggregateSummary {
  prs: number
  ocrSucceeded: number
  ocrFailed: number
  avgBaselineMs: number
  avgOcrMs: number
  baselineFindings: number
  ocrFindings: number
  baselineInline: number
  ocrInline: number
  shared: number
  baselineOnly: number
  ocrOnly: number
  totalOcrTokens: number
}

export function summarizeFlightEvals(items: WorkItem[]): FlightAggregateSummary | undefined {
  const evals = items
    .map(item => item.flightEval ?? [...(item.reviewHistory ?? [])].reverse().find(entry => entry.flightEval)?.flightEval)
    .filter((entry): entry is ReviewFlightEval => !!entry)
  if (!evals.length) return undefined
  let ocrSucceeded = 0
  let ocrFailed = 0
  let baselineMs = 0
  let ocrMs = 0
  let baselineFindings = 0
  let ocrFindings = 0
  let baselineInline = 0
  let ocrInline = 0
  let shared = 0
  let baselineOnly = 0
  let ocrOnly = 0
  let totalOcrTokens = 0
  for (const entry of evals) {
    baselineMs += entry.baseline.durationMs
    ocrMs += entry.ocr.durationMs
    baselineFindings += entry.baseline.findings.length
    baselineInline += entry.baseline.inlineMatches
    if (entry.ocr.state === 'done') {
      ocrSucceeded++
      ocrFindings += entry.ocr.findings.length
      ocrInline += entry.ocr.inlineMatches
      shared += entry.overlap.shared
      baselineOnly += entry.overlap.baselineOnly
      ocrOnly += entry.overlap.ocrOnly
      totalOcrTokens += entry.ocr.totalTokens ?? 0
    } else if (entry.ocr.state === 'failed') {
      ocrFailed++
    }
  }
  return {
    prs: evals.length,
    ocrSucceeded,
    ocrFailed,
    avgBaselineMs: Math.round(baselineMs / evals.length),
    avgOcrMs: Math.round(ocrMs / evals.length),
    baselineFindings,
    ocrFindings,
    baselineInline,
    ocrInline,
    shared,
    baselineOnly,
    ocrOnly,
    totalOcrTokens,
  }
}
