import type { PrCommand } from './prCommands'

const usage = [
  'list review|mine [offset]',
  'show <item>',
  'review <item> <version>',
  'recheck <item> <version> <comment>',
  'job <job>',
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
  if (action === 'rules') return parseRules(args)
  if (action === 'list' && (item === 'review' || item === 'mine') && args.length <= 3 && (version === undefined || /^\d+$/.test(version))) {
    return { action, kind: item, offset: Number(version ?? 0) }
  }
  if (action === 'show' && args.length === 2) return { action, item }
  if (action === 'job' && args.length === 2) return { action, job: item }
  if (action === 'review' && args.length === 3) return { action, item, version }
  if (action === 'recheck' && args.length === 4) return { action, item, version, comment }
  throw new Error(`参数错误：${usage.join(' | ')}`)
}

async function main(args: string[]) {
  if (!args.length || args.length === 1 && args[0] === '--help') return { usage }
  const input = parse(args)
  const port = Number(process.env.REVIEWFLOW_PORT || 5173)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口应为 1024–65535。')
  const response = await fetch(`http://127.0.0.1:${port}/api/pr-command`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(input.action === 'azure-add' ? 120000 : 15000),
    headers: { 'X-ReviewFlow-Client': 'local', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('未连接本地 ReviewFlow 服务，请检查端口。')
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || `请求失败 (${response.status})`)
  return result
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2))))
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(JSON.stringify({ error: message === 'fetch failed' ? '无法连接本机 ReviewFlow，请检查服务和 REVIEWFLOW_PORT。' : message }))
  process.exitCode = 1
}
