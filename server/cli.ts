import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { PrCommand } from './prCommands'

const usage = [
  'list review|mine [offset]',
  'show <item>',
  'review <item> <version>',
  'recheck <item> <version> <comment>',
  'edit-mine <item> <version> <instruction> --confirm',
  'job <job>',
  'dashboard [--review|--mine|<item>] [--open]',
  'ownership machine',
  'ownership enable <project> <repository> <alias> --confirm',
  'ownership sessions|status <item>',
  'ownership bind <item> <head> <thread> --confirm',
  'ownership claim|release <item> <ownership-version> --confirm',
  'ownership transfer <item> <ownership-version> <destination-machine> --confirm',
  'rules list',
  'rules targets [offset]',
  'rules azure-add <project> <repository> <mode> <emails-comma-separated> <passes-json> --confirm',
  'rules enable <project> <author> <ruleVersion> [passes-json] --confirm',
  'rules configure <project> <author> <ruleVersion> <passes-json|default> --confirm',
  'rules disable|delete <project> <author> <ruleVersion> --confirm',
  'rules local on|off <localVersion> --confirm',
]

function parseRules(args: string[]): PrCommand {
  const [, operation, first, second] = args
  if (operation === 'list' && args.length === 2) return { action: 'rules' }
  if (operation === 'targets' && (args.length === 2 || args.length === 3 && /^\d+$/.test(first))) {
    return { action: 'targets', offset: Number(first ?? 0) }
  }
  if (args.at(-1) !== '--confirm') throw new Error('更改规则前请先核对目标和发布权限，再明确传入 --confirm。')
  if (operation === 'azure-add' && args.length === 8) {
    return { action: 'azure-add', project: first, repository: second, mode: args[4], emails: args[5].split(','), plan: args[6], confirm: true }
  }
  if (operation === 'local' && args.length === 5 && (first === 'on' || first === 'off')) {
    return { action: 'local-rule', enabled: first === 'on', version: second, confirm: true }
  }
  const [, , project, author, version, plan] = args
  if ((operation === 'enable' || operation === 'disable' || operation === 'delete') && args.length === 6) {
    return { action: 'rule', operation, project, author, version, confirm: true }
  }
  if ((operation === 'configure' || operation === 'enable') && args.length === 7) {
    return { action: 'rule', operation, project, author, version, plan, confirm: true }
  }
  throw new Error(`规则参数错误：${usage.filter(line => line.startsWith('rules ')).join(' | ')}`)
}

function parse(args: string[]): PrCommand {
  const [action, item, version, comment] = args
  if (action === 'ownership') {
    const [, operation, id, expected, value] = args
    if (operation === 'machine' && args.length === 2) return { action, request: { operation } }
    if ((operation === 'status' || operation === 'sessions') && args.length === 3) return { action, request: { operation, item: id } }
    if (args.at(-1) !== '--confirm') throw new Error('请核对仓库、PR 和机器归属后明确传入 --confirm。')
    if (operation === 'enable' && args.length === 6) return { action, request: { operation, project: id, repository: expected, alias: value, confirm: true } }
    if (operation === 'bind' && args.length === 6) return { action, request: { operation, item: id, head: expected, thread: value, confirm: true } }
    if (operation === 'transfer' && args.length === 6) return { action, request: { operation, item: id, version: expected, machine: value, confirm: true } }
    if ((operation === 'claim' || operation === 'release') && args.length === 5) return { action, request: { operation, item: id, version: expected, confirm: true } }
    throw new Error('归属参数错误，请查看 --help。')
  }
  if (action === 'rules') return parseRules(args)
  if (action === 'list' && (item === 'review' || item === 'mine') && args.length <= 3 && (version === undefined || /^\d+$/.test(version))) {
    return { action, kind: item, offset: Number(version ?? 0) }
  }
  if (action === 'show' && args.length === 2) return { action, item }
  if (action === 'job' && args.length === 2) return { action, job: item }
  if (action === 'review' && args.length === 3) return { action, item, version }
  if (action === 'recheck' && args.length === 4) return { action, item, version, comment }
  if (action === 'edit-mine') {
    if (args.length !== 5 || args[4] !== '--confirm') throw new Error('本地修改需要指定 PR、版本、修改要求并明确传入 --confirm。')
    return { action, item, version, instruction: args[3], confirm: true }
  }
  throw new Error(`参数错误：${usage.join(' | ')}`)
}

async function request(origin: string, input: PrCommand) {
  const response = await fetch(`${origin}/api/pr-command`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(input.action === 'azure-add' || input.action === 'ownership' ? 120000 : 15000),
    headers: { 'X-ReviewFlow-Client': 'local', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('未连接本地 ReviewFlow 服务，请检查端口。')
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || `请求失败 (${response.status})`)
  return result
}

async function dashboard(origin: string, args: string[]) {
  const open = args.at(-1) === '--open'
  const targets = open ? args.slice(0, -1) : args
  const [target] = targets
  if (targets.length > 1 || target === '' || target?.startsWith('-') && !['--review', '--mine'].includes(target)) {
    throw new Error('用法：dashboard [--review|--mine|<item>] [--open]')
  }
  const page = await fetch(origin, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(5000) })
  if (!page.ok || !page.headers.get('content-type')?.includes('text/html')) {
    throw new Error('Dashboard 不可用。仅 API 模式不提供网页，请在服务空闲后切换到 npm start 或 npm run dev。')
  }
  const url = new URL('/#desk', origin)
  if (target === '--mine' || target === '--review') url.searchParams.set('view', target.slice(2))
  else if (target) {
    await request(origin, { action: 'show', item: target })
    url.searchParams.set('item', target)
  }
  if (open) {
    const launch = promisify(execFile)
    if (process.platform === 'win32') await launch('rundll32.exe', ['url.dll,FileProtocolHandler', url.href])
    else await launch(process.platform === 'darwin' ? 'open' : 'xdg-open', [url.href])
  }
  return { url: url.href, launchRequested: open }
}

async function main(args: string[]) {
  if (!args.length || args.length === 1 && args[0] === '--help') return { usage }
  const port = Number(process.env.REVIEWFLOW_PORT || 5173)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口应为 1024–65535。')
  const origin = `http://127.0.0.1:${port}`
  if (args[0] === 'dashboard') return dashboard(origin, args.slice(1))
  return request(origin, parse(args))
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))))
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(JSON.stringify({ error: message === 'fetch failed' ? '无法连接本机 ReviewFlow，请检查服务和 REVIEWFLOW_PORT。' : message }))
  process.exitCode = 1
}
