export type Platform = 'local' | 'github' | 'azure'
export type Mode = 'review' | 'comment' | 'edit' | 'publish'
export type Verification = 'none' | 'node' | 'npm' | 'pytest' | 'dotnet'
export type Kind = 'mine' | 'review' | 'task' | 'issue'
export type JobKind = 'review' | 'validate' | 'implement' | 'edit' | 'answer' | 'chat'
export type JobState = 'queued' | 'running' | 'done' | 'failed' | 'superseded' | 'cancelled'
export type State = 'idle' | 'queued' | 'running' | 'waiting' | 'done' | 'draft' | 'ignored' | 'failed' | 'linked' | 'local' | 'closed'
export type Build = 'passed' | 'failed' | 'running' | 'none'

export interface Settings {
  root: string
  interval: number
  autoReview: boolean
  autoValidate: boolean
  autoFix: boolean
  autoReply: boolean
  pullTasks: boolean
  pullIssues: boolean
  autoImplement: boolean
  authors: string[]
  routes: Record<string, string>
  githubIdentity: string
  azureIdentity: string
}

export interface ProjectInput {
  platform: Platform
  slug: string
  path: string
  identity: string
  mode: Mode
  test: Verification
  enabled: boolean
  base: string
  head: string
  user: string
}

export interface Project extends ProjectInput {
  id: string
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

export interface TaskRun {
  id: string
  kind: JobKind
  item: string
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
  changed: boolean
  pushed?: string
  blocked?: string
  changeHash?: string
}

export interface Diagnostics {
  codex: string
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
  diagnostics: Diagnostics
}

export const isWork = (item: WorkItem) => item.kind === 'issue' || item.kind === 'task'
export const platformName: Record<Platform, string> = { github: 'GitHub', azure: 'Azure DevOps', local: '本地 Git' }
export const modeName: Record<Mode, string> = { review: '只读评审', comment: '仅发布评论', edit: '本地修改', publish: '自动发布' }
export const canEdit = (mode?: Mode) => mode === 'edit' || mode === 'publish'
export const canComment = (mode?: Mode) => mode === 'comment' || mode === 'publish'
export const checkNames: Record<Verification, string> = { none: '仅检查差异', node: 'node --test', npm: 'npm test', pytest: 'python -m pytest', dotnet: 'dotnet test --no-restore' }
export const jobNames: Record<JobKind, string> = { review: '代码评审', validate: '验证评论', implement: '实现任务', edit: '修改代码', answer: '继续处理', chat: '对话' }
export const label = (item: WorkItem) => item.kind === 'issue' ? `GitHub Issue #${item.number}` : item.kind === 'task' ? `${item.platform === 'local' ? '本地任务' : 'ADO Task'} #${item.number}` : item.platform === 'local' ? '本地评审' : `PR #${item.number}`

export function buildStatus(checks: Check[]): Build {
  for (const status of ['failed', 'running', 'passed'] as const) if (checks.some(check => check.status === status)) return status
  return 'none'
}

export function reviewToken(item: WorkItem) {
  return item.reviewToken ?? `${item.head}:${item.target}`
}

export function currentReview(item: WorkItem) {
  return item.kind === 'review' && !item.draft && !item.closed && !item.question && item.state === 'done' &&
    item.reviewed === reviewToken(item) && Array.isArray(item.findings)
}

export function noFindings(item: WorkItem) {
  return currentReview(item) && item.findings?.length === 0
}

export function needsApproval(item: WorkItem) {
  return noFindings(item) && item.platform !== 'local' && item.myApproval !== 'approved' && item.myApproval !== 'unknown'
}

export interface ApprovalPrompt {
  ticket: string
  item: string
  head: string
  actor: string
  expires: number
}
