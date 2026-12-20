import type { Comment, Project, Settings, WorkItem } from '../../shared/model'
import { authorization } from '../auth'
import { clean, InputError, run } from '../system'

export interface Feed {
  project: Project
  prs: WorkItem[]
  tasks: WorkItem[]
  tasksRead: boolean
  warning?: string
}

export interface PlatformClient {
  sync: (project: Project, settings: Settings, tracked?: ReadonlySet<string>) => Promise<Feed>
  reviewDetails?: (item: WorkItem) => Promise<Pick<WorkItem, 'description' | 'comments' | 'checks' | 'updated'>>
  checkHead: (item: WorkItem) => Promise<string>
  review: (item: WorkItem, body: string) => Promise<void>
  reply: (item: WorkItem, comment: Comment, body: string) => Promise<void>
  createPr: (task: WorkItem, branch: string, base: string, body: string) => Promise<{ number: number; url: string }>
}

export type Transport = (path: string, body?: unknown, verb?: 'PUT') => Promise<unknown>

export function transport(project: Project, settings: Settings): Transport {
  const github = project.platform === 'github'
  return async (path, body, verb) => {
    const auth = await authorization(project, settings)
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new InputError('无效的平台请求地址。')
    const method = verb || (body === undefined ? 'GET' : 'POST')
    const input = body === undefined ? undefined : JSON.stringify(body)
    if (github && auth === 'gh') {
      const args = ['api', '--hostname', 'github.com', '--method', method, path]
      if (input !== undefined) args.push('--input', '-')
      const output = await run('gh', args, { input, env: { GH_PROMPT_DISABLED: '1' }, timeout: 35000, limit: 20_000_000 })
      return output.trim() ? JSON.parse(output) : {}
    }
    const url = (github ? 'https://api.github.com' : 'https://dev.azure.com') + path
    const response = await fetch(url, {
      method, body: input, redirect: 'error', signal: AbortSignal.timeout(35000),
      headers: { Authorization: auth, 'User-Agent': 'ReviewFlow-local', Accept: 'application/json', 'Content-Type': 'application/json' },
    })
    if (!response.ok) {
      const hint = response.status === 401 ? '身份未授权，请检查配置的环境变量' : response.status === 403 ? '权限不足或达到平台限制' : response.status === 404 ? '仓库或记录不存在，或无访问权限' : response.status === 429 ? '请求过于频繁，请调大同步间隔' : '请检查平台状态与权限'
      throw new Error(`${project.platform} HTTP ${response.status}：${hint}`)
    }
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
