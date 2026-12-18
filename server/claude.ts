import { outputSchema, parseResult, promptFor, type Assistant } from './codex'
import { run } from './system'

export const claudeProgram = () => process.env.REVIEWFLOW_CLAUDE_BIN || 'claude'

export function claudeReviewArgs(model: string) {
  return ['--print', '--output-format', 'json', '--json-schema', outputSchema, '--model', model,
    '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}', '--permission-mode', 'dontAsk', '--tools', '',
    '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']
}

export function parseClaudeResult(response: string) {
  const envelope = JSON.parse(response)
  if (envelope.type !== 'result' || envelope.subtype !== 'success' || envelope.is_error || !envelope.structured_output) {
    throw new Error('Claude Code 未完成结构化评审。')
  }
  return parseResult(JSON.stringify(envelope.structured_output))
}

export const localClaude: Assistant = async request => {
  if (request.kind !== 'review' || request.writable || request.pass?.reviewer !== 'opus' || request.thread) throw new Error('Claude Code 只支持独立的只读评审。')
  if (request.patch.length > 90000) throw new Error('变更超过只读评审的 90000 字符限制，请拆分 PR。')
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  request.onStage('Claude Code 正在分析')
  let response: string
  try {
    response = await run(claudeProgram(), claudeReviewArgs(request.pass.model), {
      cwd: request.cwd, signal: request.signal, input: promptFor(request), env, timeout: 20 * 60000,
    })
  } catch (error) {
    request.signal.throwIfAborted()
    const message = error instanceof Error ? error.message : ''
    if (/ENOENT|无法启动/.test(message)) throw new Error('未找到 Claude Code，请检查安装或 REVIEWFLOW_CLAUDE_BIN。')
    if (/unknown option|invalid option/i.test(message)) throw new Error('请更新 Claude Code 至支持只读评审选项和 --json-schema 的版本。')
    if (/issue with the selected model|model.not.found|invalid.model|unknown.model/i.test(message)) throw new Error('Claude Code 无法使用所选模型。请核对账号权限，或在评审规则中修改模型 ID。')
    throw new Error('Claude Code 未完成，请检查登录、模型 ID、服务端环境变量和网络。')
  }
  try { return parseClaudeResult(response) } catch { throw new Error('Claude Code 未返回有效的结构化结果，请检查模型和输出支持。') }
}
