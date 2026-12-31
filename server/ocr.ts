import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { z } from 'zod'
import type { Finding, OcrEffort } from '../shared/model'
import type { Assistant, AssistantOutput, AssistantRequest } from './codex'
import { codeReviewSkillBody } from './reviewSkill'
import { clean, messageOf, run } from './system'

const ocrCommentSchema = z.object({
  path: z.string(),
  start_line: z.number().int().optional(),
  end_line: z.number().int().optional(),
  content: z.string(),
  category: z.string().optional(),
  severity: z.string().optional(),
  suggestion_code: z.string().optional(),
})

const ocrOutputSchema = z.object({
  status: z.string().optional(),
  review_status: z.string().optional(),
  message: z.string().optional(),
  comments: z.array(ocrCommentSchema).optional(),
  summary: z.object({
    files_reviewed: z.number().optional(),
    comments: z.number().optional(),
    total_tokens: z.number().optional(),
    budget_exceeded: z.boolean().optional(),
  }).optional(),
  warnings: z.array(z.unknown()).optional(),
  manifest: z.object({
    terminal_state: z.string().optional(),
    coverage: z.object({
      selected: z.array(z.unknown()).optional(),
      completed: z.array(z.unknown()).optional(),
      failed: z.array(z.object({ path: z.string().optional(), reason: z.string().optional() }).passthrough()).optional(),
      waived: z.array(z.unknown()).optional(),
      excluded: z.array(z.unknown()).optional(),
    }).optional(),
  }).optional(),
}).passthrough()

export interface OcrCommand {
  program: string
  prefix: string[]
}

export function resolveOcrCommand(): OcrCommand {
  const override = process.env.REVIEWFLOW_OCR_BIN?.trim()
  if (override) return { program: override, prefix: [] }
  if (process.platform === 'win32') {
    const entries = (process.env.PATH || '').split(delimiter).filter(Boolean)
    for (const dir of entries) {
      for (const exe of ['opencodereview.exe', 'ocr.exe']) {
        const candidate = join(dir, exe)
        if (existsSync(candidate)) return { program: candidate, prefix: [] }
      }
      const cmdShim = join(dir, 'ocr.cmd')
      if (existsSync(cmdShim)) {
        const ocrJs = join(dir, 'node_modules', '@alibaba-group', 'open-code-review', 'bin', 'ocr.js')
        if (existsSync(ocrJs)) return { program: process.execPath, prefix: [ocrJs] }
      }
    }
  }
  return { program: 'ocr', prefix: [] }
}

export async function ocrVersion(): Promise<string> {
  const { program, prefix } = resolveOcrCommand()
  try {
    const output = await run(program, [...prefix, '--version'], { timeout: 10000 })
    return output.trim().split(/\r?\n/)[0]?.slice(0, 100) || '可用'
  } catch {
    return '不可用'
  }
}

function mapSeverity(severity?: string): Finding['priority'] {
  const normalized = (severity || '').trim().toLowerCase()
  if (normalized === 'critical' || normalized === 'high') return 'P1'
  if (normalized === 'medium') return 'P2'
  return 'P3'
}

export function parseOcrOutput(raw: string): AssistantOutput {
  const data = ocrOutputSchema.parse(JSON.parse(raw))
  const status = (data.status || data.manifest?.terminal_state || '').trim().toLowerCase()
  const failedItems = data.manifest?.coverage?.failed ?? []
  const budgetExceeded = !!data.summary?.budget_exceeded
  if (status && !['complete', 'completed', 'success', 'empty', 'no_changes', 'skipped'].includes(status)) {
    const detail = data.message || (failedItems.length ? `${failedItems.length} files failed` : status)
    throw new Error(`OCR 评审未完整完成 (${status})：${detail}`)
  }
  if (failedItems.length > 0 || budgetExceeded) {
    const detail = failedItems.map(item => item.path || item.reason || 'unknown').slice(0, 5).join(', ')
    throw new Error(`OCR 评审存在未覆盖文件（${failedItems.length} 项${budgetExceeded ? '，触发 token 预算上限' : ''}）：${detail || '请检查范围'}`)
  }
  const findings: Finding[] = (data.comments ?? []).slice(0, 60).map(comment => {
    const line = comment.start_line && comment.start_line > 0 ? comment.start_line
      : comment.end_line && comment.end_line > 0 ? comment.end_line : 1
    const file = clean(comment.path.replaceAll('\\', '/').replace(/^\.\//, '')).slice(0, 500)
    const text = clean(comment.content.trim().replace(/^P[1-3]\s*[:：-]\s*/i, '')).slice(0, 4000)
    return { file, line, priority: mapSeverity(comment.severity), text }
  })
  const filesReviewed = data.summary?.files_reviewed ?? data.manifest?.coverage?.completed?.length
  const totalTokens = data.summary?.total_tokens
  const summaryText = findings.length
    ? `OCR review completed (${filesReviewed ?? '?'} file(s) reviewed, ${findings.length} finding(s)).`
    : (data.message && !/looks good/i.test(data.message) ? clean(data.message).slice(0, 500) : `No issues found (${filesReviewed ?? 0} file(s) reviewed).`)
  return {
    summary: summaryText,
    question: '',
    choices: [],
    findings,
    decisions: [],
    meta: {
      totalTokens,
      filesReviewed,
      coverageComplete: failedItems.length === 0 && !budgetExceeded,
    },
  }
}

export function buildOcrRuleFile(englishOnly: boolean): string {
  const languageDirective = englishOnly
    ? 'MANDATORY LANGUAGE RULE: Write every review comment strictly in English prose regardless of PR or code language. Preserve exact file paths, identifiers, and minimal non-Latin code/test literals inside inline backticks (`...`).'
    : '请使用简体中文撰写评审意见，保留准确文件路径与代码标识符。'
  return JSON.stringify({
    rules: [{
      path: '**/*',
      merge_system_rule: true,
      rule: `${languageDirective}\n\n${codeReviewSkillBody()}`,
    }],
  })
}

export function buildOcrBackground(request: AssistantRequest): string {
  const { item, instruction } = request
  const failedChecks = item.checks
    .filter(check => check.status === 'failed')
    .map(check => `- ${check.name}: ${(check.detail || 'failed').slice(0, 600)}`)
    .join('\n')
  const sections = [
    `PR #${item.number}: ${item.title}`,
    item.source && item.target ? `Branch: ${item.source} -> ${item.target}` : '',
    item.description ? `Description:\n${item.description.slice(0, 3500)}` : '',
    failedChecks ? `Failed checks:\n${failedChecks}` : '',
    instruction ? `Additional reviewer instruction:\n${instruction.slice(0, 1200)}` : '',
  ].filter(Boolean)
  // OCR enforces an 8000-char sanitized limit on --background-file.
  return clean(sections.join('\n\n')).slice(0, 7200)
}

export function ocrReviewArgs(options: {
  repoDir: string
  outFile: string
  ruleFile: string
  backgroundFile?: string
  from?: string
  to?: string
  model?: string
  provider?: string
  effort?: OcrEffort
  probe?: boolean
}): string[] {
  const args = [
    'review',
    '--repo', options.repoDir,
    '--audience', 'agent',
    '--format', 'json',
    '--output', options.outFile,
    '--rule', options.ruleFile,
    '--effort', options.probe ? 'low' : (options.effort || 'medium'),
  ]
  if (options.probe) args.push('--no-filter')
  if (options.from && options.to) args.push('--from', options.from, '--to', options.to)
  if (options.model) args.push('--model', options.model)
  if (options.provider) args.push('--provider', options.provider)
  if (options.backgroundFile) args.push('--background-file', options.backgroundFile)
  return args
}

async function prepareProbeRepo(dir: string, signal: AbortSignal) {
  const git = (args: string[]) => run('git', args, { cwd: dir, signal, timeout: 15000 })
  await git(['init', '-b', 'main'])
  await git(['config', 'user.email', 'probe@reviewflow.local'])
  await git(['config', 'user.name', 'ReviewFlow Probe'])
  await git(['config', 'core.safecrlf', 'false'])
  writeFileSync(join(dir, 'sample.ts'), 'export const total = 2 + 2\n', 'utf8')
  await git(['add', 'sample.ts'])
  await git(['commit', '-m', 'base'])
  const base = (await git(['rev-parse', 'HEAD'])).trim()
  writeFileSync(join(dir, 'sample.ts'), 'export const total = 4\n', 'utf8')
  await git(['add', 'sample.ts'])
  await git(['commit', '-m', 'head'])
  const head = (await git(['rev-parse', 'HEAD'])).trim()
  return { base, head }
}

export const localOcr: Assistant = async request => {
  if (request.kind !== 'review' || request.writable) throw new Error('OCR CLI 只支持只读代码评审。')
  const { program, prefix } = resolveOcrCommand()
  const workDir = mkdtempSync(join(tmpdir(), 'reviewflow-ocr-'))
  try {
    const outFile = join(workDir, 'result.json')
    const ruleFile = join(workDir, 'rule.json')
    const englishOnly = request.item.platform !== 'local'
    writeFileSync(ruleFile, buildOcrRuleFile(englishOnly), 'utf8')

    let repoDir = request.cwd
    let from: string | undefined
    let to: string | undefined
    let backgroundFile: string | undefined

    if (request.probe) {
      repoDir = join(workDir, 'probe-repo')
      const probeDir = mkdtempSync(join(workDir, 'probe-'))
      repoDir = probeDir
      const refs = await prepareProbeRepo(probeDir, request.signal)
      from = refs.base
      to = refs.head
    } else {
      const bg = buildOcrBackground(request)
      if (bg.trim()) {
        backgroundFile = join(workDir, 'background.md')
        writeFileSync(backgroundFile, bg, 'utf8')
      }
      if (request.item.base && request.item.head && !(request.item.platform === 'local' && request.item.source === 'WORKTREE')) {
        from = request.item.base
        to = request.item.head
      }
    }

    const model = request.pass?.model || process.env.REVIEWFLOW_MODEL || undefined
    const provider = process.env.REVIEWFLOW_OCR_PROVIDER?.trim() || undefined
    const args = [...prefix, ...ocrReviewArgs({
      repoDir, outFile, ruleFile, backgroundFile, from, to, model, provider,
      effort: request.ocrEffort || 'medium',
      probe: request.probe,
    })]

    const env: NodeJS.ProcessEnv = {}
    for (const key of ['OCR_HOME', 'OCR_LLM_TIMEOUT', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']) {
      if (process.env[key]) env[key] = process.env[key]
    }
    if (dirname(program) && process.platform === 'win32') {
      // Preserve PATH from environment() inside run()
    }

    request.onStage(`OCR · ${model || '默认模型'} 正在分析`)
    try {
      await run(program, args, {
        cwd: repoDir, signal: request.signal, env, timeout: 35 * 60000, limit: 32 * 1024 * 1024,
      })
    } catch (failure) {
      if (request.signal.aborted) throw new Error('任务已取消')
      const detail = messageOf(failure)
      if (/ENOENT|无法启动/.test(detail)) throw new Error('未找到 OCR CLI，请安装 @alibaba-group/open-code-review 或设置 REVIEWFLOW_OCR_BIN。')
      throw new Error(`OCR 评审未完成：${detail}`)
    }
    if (!existsSync(outFile)) throw new Error('OCR 未输出结构化结果文件。')
    const raw = readFileSync(outFile, 'utf8')
    try {
      return parseOcrOutput(raw)
    } catch (error) {
      throw new Error(`OCR 结果解析失败：${messageOf(error)}`)
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
