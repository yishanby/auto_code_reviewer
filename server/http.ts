import { createHmac, timingSafeEqual } from 'node:crypto'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, resolve } from 'node:path'
import { z } from 'zod'
import { prCommand } from './prCommands'
import { githubAccounts } from './githubAccounts'
import { Service } from './service'
import { InputError, messageOf, within } from './system'

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon',
}

async function read(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > limit) throw new InputError('请求体过大。', 413)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function exact(left: string, right: string) {
  const first = Buffer.from(left)
  const second = Buffer.from(right)
  return first.length === second.length && timingSafeEqual(first, second)
}

async function webhook(req: IncomingMessage, path: string, service: Service) {
  if (req.method !== 'POST') throw new InputError('只接受 POST', 405)
  const github = path === '/hooks/github'
  const secret = github ? process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET : process.env.REVIEWFLOW_ADO_WEBHOOK_SECRET
  if (!secret || !github && path !== '/hooks/azure') throw new InputError('未启用该事件入口。', 404)
  const body = await read(req, 4_000_000)
  const expected = github ? `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` : `Basic ${Buffer.from(`reviewflow:${secret}`).toString('base64')}`
  const given = req.headers[github ? 'x-hub-signature-256' : 'authorization']
  if (typeof given !== 'string' || !exact(expected, given)) throw new InputError('事件认证失败。', 401)
  const payload = JSON.parse(body.toString('utf8'))
  const event = github ? req.headers['x-github-event'] : payload?.eventType
  const accepted = github ? ['pull_request', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread', 'issue_comment', 'issues', 'check_run', 'check_suite', 'status', 'push'].includes(String(event))
    : /^(git\.(pullrequest|push)|workitem\.|build\.|ms\.vss-code\.git-pullrequest-comment-event)/.test(String(event))
  if (accepted) service.wake()
  return { accepted }
}

async function api(req: IncomingMessage, url: URL, service: Service) {
  const path = url.pathname
  const store = service.store
  if (req.headers['x-reviewflow-client'] !== 'local') throw new InputError('请使用 ReviewFlow 本地界面。', 403)
  if (req.method === 'GET') {
    const query = url.searchParams
    if (path === '/api/github-accounts') return githubAccounts()
    if (path === '/api/workspace') return Number(query.get('since')) === store.version ? { version: store.version } : store.snapshot(service.diagnostics)
    if (path === '/api/history') return store.messages(query.get('session') || '', 5000)
    if (path === '/api/conversations') return service.conversations.candidates(query.get('item') || '', query.get('thread') || undefined)
    if (path === '/api/search') return store.search((query.get('q') || '').slice(0, 150))
    if (path === '/api/trees') return service.inspect()
    if (path === '/api/changes') return service.diff(query.get('tree') || '')
  } else if (req.method === 'POST') {
    if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new InputError('请提交 JSON 数据。', 415)
    const value = JSON.parse((await read(req, 100000)).toString('utf8'))
    if (path === '/api/pr-command') return prCommand(service, value)
    if (path === '/api/projects') return service.project(value)
    if (path === '/api/sample') return service.sample()
    if (path === '/api/settings') service.settings(value)
    else if (path === '/api/review-rules') service.reviewRule(value)
    else if (path === '/api/review-models/test') return service.testModels(value)
    else if (path === '/api/review-once') service.reviewOnce(value)
    else if (path === '/api/review-details') await service.worker.loadReviewDetails(z.object({ item: z.string().min(1) }).parse(value).item)
    else if (path === '/api/pr-commits') {
      const parsed = z.object({ item: z.string().min(1), refresh: z.boolean().optional() }).strict().parse(value)
      return service.worker.loadCommits(parsed.item, !!parsed.refresh)
    }
    else if (path === '/api/review-batch') return service.reviewBatch(value)
    else if (path === '/api/conversations/link') await service.conversations.bind(value)
    else if (path === '/api/projects/enable') service.enable(value)
    else if (path === '/api/sync') service.sync()
    else if (path === '/api/assign') service.assign(value)
    else if (path === '/api/message') service.submit(value)
    else if (path === '/api/comments/recheck') service.recheck(value)
    else if (path === '/api/publish-local') service.publishLocal(value)
    else if (path === '/api/approval/prepare') return service.approvals.prepare(value)
    else if (path === '/api/approval/confirm') await service.approvals.confirm(value)
    else if (path === '/api/tasks') return service.localTask(value)
    else if (path === '/api/cleanup') return service.cleanup(value)
    else if (path === '/api/retry') service.worker.retry(z.object({ id: z.string() }).parse(value).id)
    else if (path === '/api/cancel') service.worker.cancel(z.object({ id: z.string() }).parse(value).id)
    else throw new InputError('接口不存在。', 404)
    return { ok: true }
  }
  throw new InputError('接口不存在。', 404)
}

function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(data))
}

type WebMiddleware = (request: IncomingMessage, response: ServerResponse) => void

export function httpServer(service: Service, development?: () => WebMiddleware, apiOnly = false) {
  const dist = resolve('dist')
  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('X-Frame-Options', 'DENY')
    response.setHeader('Referrer-Policy', 'no-referrer')
    try {
      const host = request.headers.host
      if (!host || ![`127.0.0.1:${request.socket.localPort}`, `localhost:${request.socket.localPort}`].includes(host.toLowerCase())) throw new InputError('只接受本机请求。', 403)
      const url = new URL(request.url || '/', `http://${host}`)
      if (url.pathname.startsWith('/hooks/')) return json(response, 202, await webhook(request, url.pathname, service))
      if (request.headers.origin && request.headers.origin !== `http://${host}`) throw new InputError('无效的请求来源。', 403)
      if (url.pathname.startsWith('/api/')) return json(response, 200, await api(request, url, service))
      if (apiOnly) throw new InputError('仅启用了 API 服务。', 404)
      if (development) return development()(request, response)
      const file = resolve(dist, url.pathname === '/' ? 'index.html' : `.${decodeURIComponent(url.pathname)}`)
      const type = mime[extname(file)]
      if (!type || !within(dist, file) || !existsSync(file) || !statSync(file).isFile() || !['HEAD', 'GET'].includes(request.method ?? '')) throw new InputError('资源不存在。', 404)
      response.setHeader('Content-Type', type)
      response.setHeader('Cache-Control', extname(file) === '.html' ? 'no-store' : 'no-cache')
      response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
      createReadStream(file).on('error', () => response.destroy()).pipe(response)
    } catch (error) {
      if (response.headersSent) return response.destroy()
      if (error instanceof z.ZodError) return json(response, 400, { error: `参数错误：${error.issues[0]?.path.join('.')} ${error.issues[0]?.message}` })
      if (error instanceof SyntaxError) return json(response, 400, { error: '无效的 JSON' })
      return json(response, error instanceof InputError ? error.status : 500, { error: messageOf(error) })
    }
  })
}
