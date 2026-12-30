import type { Comment, CommitEntry, Finding, Project, Settings, WorkItem } from '../../shared/model'
import { authorization, identity } from '../auth'
import { githubAccountRef } from '../githubAccounts'
import { clean, InputError, run } from '../system'

export interface Feed {
  project: Project
  prs: WorkItem[]
  tasks: WorkItem[]
  tasksRead: boolean
  warning?: string
  findingThreads?: Map<string, Comment[]>
}

export interface PlatformClient {
  verifyAccess?: () => Promise<void>
  resolveReviewAuthor?: (email: string) => Promise<string>
  latestCommitTime?: (item: WorkItem) => Promise<number>
  commits?: (item: WorkItem, signal?: AbortSignal) => Promise<CommitEntry[]>
  sync: (project: Project, settings: Settings, tracked?: ReadonlySet<string>, signal?: AbortSignal) => Promise<Feed>
  reviewDetails?: (item: WorkItem) => Promise<Pick<WorkItem, 'description' | 'comments' | 'checks' | 'updated'>>
  reviewThreads?: (item: WorkItem) => Promise<Comment[]>
  checkHead: (item: WorkItem) => Promise<string>
  waitForQuota?: (signal?: AbortSignal) => Promise<void>
  review: (item: WorkItem, body: string, location?: Pick<Finding, 'file' | 'line'>) => Promise<void>
  reply: (item: WorkItem, comment: Comment, body: string) => Promise<void>
  createPr: (task: WorkItem, branch: string, base: string, body: string) => Promise<{ number: number; url: string }>
}

export type Transport = (path: string, body?: unknown, verb?: 'PUT', page?: { continuation?: string }) => Promise<unknown>

// A sync, the worker and the UI use different clients but share the same ADO quota.
const azureCooldowns = new Map<string, number>()

export function azureCooldown(project: Project) {
  if (project.platform !== 'azure') return 0
  const org = project.slug.split('/')[0].toLowerCase()
  return Math.max(0, (azureCooldowns.get(org) ?? 0) - Date.now())
}

function observeRetryAfter(project: Project, response: Response) {
  const raw = response.headers.get('retry-after')?.trim()
  const now = Date.now()
  const delay = raw && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : raw ? Date.parse(raw) - now : 0
  const wait = Number.isFinite(delay) && delay > 0 ? delay : response.status === 429 ? 60000 : 0
  if (!wait) return
  const org = project.slug.split('/')[0].toLowerCase()
  azureCooldowns.set(org, Math.max(azureCooldowns.get(org) ?? 0, now + wait))
}

export function transport(project: Project, settings: Settings, azureHost: 'dev' | 'vssps' = 'dev'): Transport {
  const github = project.platform === 'github'
  const pinned = github && githubAccountRef.test(identity(project, settings))
  let verified: Promise<string> | undefined
  const origin = github ? 'https://api.github.com' : azureHost === 'vssps' ? 'https://vssps.dev.azure.com' : 'https://dev.azure.com'
  return async (path, body, verb, page) => {
    const remaining = azureCooldown(project)
    if (remaining) throw new InputError(`ADO 限流暂停中，${Math.ceil(remaining / 1000)} 秒后再试。`, 429)
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new InputError('无效的平台请求地址。')
    const auth = await (pinned ? verified ??= authorization(project, settings) : authorization(project, settings))
    const method = verb || (body === undefined ? 'GET' : 'POST')
    const input = body === undefined ? undefined : JSON.stringify(body)
    if (github && auth === 'gh') {
      const args = ['api', '--hostname', 'github.com', '--method', method, path]
      if (input !== undefined) args.push('--input', '-')
      const output = await run('gh', args, { input, env: { GH_PROMPT_DISABLED: '1' }, timeout: 35000, limit: 20_000_000 })
      return output.trim() ? JSON.parse(output) : {}
    }
    const url = origin + path
    const response = await fetch(url, {
      method, body: input, redirect: 'error', signal: AbortSignal.timeout(35000),
      headers: { Authorization: auth, 'User-Agent': 'ReviewFlow-local', Accept: 'application/json', 'Content-Type': 'application/json' },
    })
    if (!github) observeRetryAfter(project, response)
    if (!response.ok) {
      if (!github && response.status === 429) throw new InputError(`ADO HTTP 429：暂停请求 ${Math.ceil(azureCooldown(project) / 1000)} 秒。`, 429)
      if (!github && response.status === 409 && path.includes('/pushes?')) throw new InputError('归属分支更新冲突，请重新查询，未自动重试。', 409)
      const hint = response.status === 401 ? '身份未授权，请检查配置的环境变量' : response.status === 403 ? '权限不足或达到平台限制' : response.status === 404 ? '仓库或记录不存在，或无访问权限' : response.status === 429 ? '请求过于频繁，请调大同步间隔' : '请检查平台状态与权限'
      throw new Error(`${project.platform} HTTP ${response.status}：${hint}`)
    }
    if (page) page.continuation = response.headers.get('x-ms-continuationtoken') || undefined
    const text = await response.text()
    if (text.length > 20_000_000) throw new Error('平台返回数据过大。')
    if (!text.trim()) return {}
    try { return JSON.parse(text) as unknown } catch { throw new Error('平台未返回 JSON，请检查访问凭据。') }
  }
}

export function date(value: string | undefined) {
  return Date.parse(value ?? '') || 0
}

export function webLink(value: string | null | undefined) {
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { return undefined }
}

export function description(value: string | null | undefined) {
  return clean(value || '').slice(0, 24000)
}

export function initialize(id: string, project: Pick<Project, 'id' | 'platform' | 'branch'>, kind: WorkItem['kind'], number: number): WorkItem {
  return {
    id, kind, number, session: id, platform: project.platform, project: project.id, origin: project.id,
    title: '', author: '', description: '', source: '', target: project.branch || 'main', head: '', base: '', updated: 0,
    checks: [], approvals: [], requested: [], comments: [], state: 'idle', note: '',
  }
}

export function prId(project: Project, number: number) {
  return `${project.id}:pr:${number}`
}

export function marker(body: string) {
  return /<!--\s*reviewflow:|^\[ReviewFlow\]/im.test(body)
}
