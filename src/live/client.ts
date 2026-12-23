import { createContext, useContext } from 'react'
import type { ApprovalPrompt, Project, Snapshot, WorkItem } from '../../shared/model'

export type Page = 'desk' | 'rules' | 'repos'
export type Scope = 'mine' | 'review' | 'tasks'
export type Tab = 'summary' | 'history' | 'comments' | 'checks' | 'approval' | 'chat' | 'changes'
export type ApprovalPreview = ApprovalPrompt | 'checking'
export type Overlay = { kind: 'details'; id: string; tab: Tab; approval?: ApprovalPreview } | { kind: 'project'; project?: Project }
  | { kind: 'history' | 'activity' | 'trees' | 'task' | 'credentials' } | null

interface LiveController {
  data: Snapshot
  time: number
  scope: Scope
  setScope: (value: Scope) => void
  go: (page: Page) => void
  busy: boolean
  show: (next: Overlay) => void
  open: (item: WorkItem, tab?: Tab) => void
  previewApproval: (item: WorkItem) => void
  post: <Result = { ok: boolean }>(endpoint: string, input?: unknown, success?: string) => Promise<Result | null>
  tell: (item: WorkItem, text: string, intent: 'answer' | 'suggest' | 'ask') => Promise<boolean>
  notify: (text: string, error?: boolean) => void
}

export const LiveContext = createContext<LiveController | null>(null)

export function useLive() {
  const live = useContext(LiveContext)
  if (!live) throw new Error('Live controller missing')
  return live
}

export async function request<Result>(endpoint: string, input?: unknown): Promise<Result> {
  const response = await fetch(`/api/${endpoint}`, {
    method: input === undefined ? 'GET' : 'POST', cache: 'no-store',
    headers: { 'X-ReviewFlow-Client': 'local', 'Content-Type': 'application/json' },
    body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(90000),
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('未连接本地 ReviewFlow 服务，请启动 npm run dev。')
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || `请求失败 (${response.status})`)
  return value
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '无法访问本地服务。'
}

export function findProject(data: Snapshot, item: WorkItem) {
  return data.projects.find(project => project.id === item.project)
}

export function activeItem(data: Snapshot, item: WorkItem) {
  if (item.closed) return false
  return !data.projects.some(project => !project.enabled && (project.id === item.origin || project.id === item.project))
}

export function jobFor(data: Snapshot, item: WorkItem) {
  return data.jobs.find(job => job.id === item.lastJob)
}

export function sessionTarget(data: Snapshot, item: WorkItem) {
  if (item.kind === 'task' || item.kind === 'issue') return data.items.find(entry => entry.id === item.linked) ?? item
  return item
}

export function linkedTree(data: Snapshot, item: WorkItem) {
  return data.trees.filter(tree => tree.session === item.session).sort((left, right) => (right.lastUsed ?? right.created) - (left.lastUsed ?? left.created))[0]
}

export const active = (data: Snapshot) => data.jobs.filter(job => ['running', 'queued'].includes(job.state))

export function elapsedTime(started: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - started) / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}
