import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareFindings, type Finding, type FlightArmMetrics, type OcrEffort, type ReviewFlightEval } from '../shared/model'
import { normalizeReviewPass, planIssue, reviewFocusLabel, reviewerName, type ModelCheck, type ReviewPass, type ReviewReport } from '../shared/review'
import { localCodex, type Assistant, type AssistantOutput } from './codex'
import { localClaude } from './claude'
import { localOcr } from './ocr'
import { initialize } from './providers/api'
import { addedLines } from './reviewer'
import { messageOf } from './system'

export function localAssistant(home: string): Assistant {
  const codex = localCodex(home)
  return request => {
    if (request.kind === 'review' && !request.writable && request.engine === 'ocr') return localOcr(request)
    return request.pass?.reviewer === 'opus' ? localClaude(request) : codex(request)
  }
}

export async function checkReviewModels(assistant: Assistant, passes: ReviewPass[], signal: AbortSignal,
  options?: { engine?: 'native' | 'ocr'; ocrEffort?: OcrEffort }): Promise<ModelCheck[]> {
  const cwd = mkdtempSync(join(tmpdir(), 'reviewflow-model-check-'))
  const item = initialize('test', { id: 'test', platform: 'local' }, 'review', 0)
  const patch = 'diff --git a/sample.ts b/sample.ts\n@@ -1 +1 @@\n-export const total = 2 + 2\n+export const total = 4\n'
  try {
    return await Promise.all(passes.map(async rawPass => {
      const pass = normalizeReviewPass(rawPass)
      try {
        await assistant({
          item, pass, patch, cwd, signal, probe: true, kind: 'review', writable: false, history: [], comments: [],
          engine: options?.engine, ocrEffort: options?.ocrEffort,
          instruction: 'Connection probe only. Return a brief structured JSON result based solely on the sample diff without calling any tools.',
          onStage() {}, onThread() {},
        })
        return pass
      } catch (error) {
        return { ...pass, error: signal.aborted ? '检测超时或已取消，请重试。' : messageOf(error) }
      }
    }))
  } finally { rmdirSync(cwd) }
}

export async function reviewPanel(passes: ReviewPass[], run: (pass: ReviewPass) => Promise<AssistantOutput>, progress: (reports: ReviewReport[]) => void): Promise<AssistantOutput> {
  const normalized = passes.map(normalizeReviewPass)
  const issue = planIssue(normalized)
  if (issue) throw new Error(issue)
  const reports: ReviewReport[] = normalized.map(pass => ({ ...pass, state: 'running', summary: '', count: 0 }))
  progress([...reports])
  const results = await Promise.all(normalized.map(async (pass, index) => {
    let result: AssistantOutput | undefined
    try {
      result = await run(pass)
      reports[index] = { ...pass, state: result.question ? 'waiting' : 'done', summary: result.summary, count: result.findings.length }
    } catch (error) {
      reports[index] = { ...pass, state: 'failed', summary: messageOf(error), count: 0 }
    }
    progress([...reports])
    return result
  }))
  const findings: Finding[] = []
  const questions: string[] = []
  let choices: string[] = []
  let totalTokens = 0
  let hasTokens = false
  let maxFilesReviewed: number | undefined
  let coverageComplete: boolean | undefined
  for (const [index, result] of results.entries()) {
    if (!result) continue
    const pass = normalized[index]
    if (result.question) {
      questions.push(`${reviewerName(pass)}：${result.question}`)
      choices = result.choices
    }
    for (const finding of result.findings) findings.push({ ...finding, reviewers: [pass.reviewer] })
    if (result.meta?.totalTokens !== undefined) { totalTokens += result.meta.totalTokens; hasTokens = true }
    if (result.meta?.filesReviewed !== undefined) maxFilesReviewed = Math.max(maxFilesReviewed ?? 0, result.meta.filesReviewed)
    if (result.meta?.coverageComplete !== undefined) coverageComplete = (coverageComplete ?? true) && result.meta.coverageComplete
  }
  const meta = hasTokens || maxFilesReviewed !== undefined || coverageComplete !== undefined
    ? { ...(hasTokens ? { totalTokens } : {}), ...(maxFilesReviewed !== undefined ? { filesReviewed: maxFilesReviewed } : {}), ...(coverageComplete !== undefined ? { coverageComplete } : {}) }
    : undefined
  return {
    summary: reports.map(report => `${reviewerName(report)} · ${reviewFocusLabel(report.focus)}：${report.state === 'failed' ? '评审失败' : report.summary}`).join('\n\n'),
    findings: findings.sort((left, right) => left.priority.localeCompare(right.priority)),
    question: questions.join('\n'), choices: questions.length === 1 ? choices : [], decisions: [],
    ...(meta ? { meta } : {}),
  }
}

function countPriorities(findings: Finding[]) {
  const counts = { P1: 0, P2: 0, P3: 0 }
  for (const finding of findings) counts[finding.priority]++
  return counts
}

function countInlineMatches(findings: Finding[], diff: string) {
  if (!findings.length || !diff) return 0
  const normalized = findings.map(({ file, line }) => `${file.replaceAll('\\', '/').replace(/^\.\//, '')}:${line}`)
  const added = addedLines(diff, new Set(normalized))
  return normalized.filter(target => added.has(target)).length
}

export interface FlightArmInput {
  result?: AssistantOutput
  reports?: ReviewReport[]
  durationMs: number
  error?: string
}

function buildArmMetrics(input: FlightArmInput, diff: string): FlightArmMetrics {
  const failedReports = input.reports?.filter(report => report.state === 'failed')
  const findings = input.result?.findings ?? []
  const error = input.error || (failedReports?.length ? failedReports.map(report => `${reviewerName(report)}: ${report.summary}`).join('；') : undefined)
  const state: FlightArmMetrics['state'] = error ? 'failed' : input.result?.question ? 'waiting' : 'done'
  return {
    state,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    summary: input.result?.summary,
    ...(error ? { error } : {}),
    findings,
    ...(input.reports ? { reports: input.reports } : {}),
    priorityCounts: countPriorities(findings),
    inlineMatches: countInlineMatches(findings, diff),
    ...(input.result?.meta?.totalTokens !== undefined ? { totalTokens: input.result.meta.totalTokens } : {}),
    ...(input.result?.meta?.filesReviewed !== undefined ? { filesReviewed: input.result.meta.filesReviewed } : {}),
    ...(input.result?.meta?.coverageComplete !== undefined ? { coverageComplete: input.result.meta.coverageComplete } : {}),
  }
}

export function buildFlightEval(options: {
  head: string
  effort: OcrEffort
  diff: string
  baseline: FlightArmInput
  ocr: FlightArmInput
}): ReviewFlightEval {
  const baseline = buildArmMetrics(options.baseline, options.diff)
  const ocr = buildArmMetrics(options.ocr, options.diff)
  const delta = compareFindings(baseline.findings, ocr.findings)
  return {
    mode: 'flight',
    effort: options.effort,
    head: options.head,
    finished: Date.now(),
    baseline,
    ocr,
    overlap: {
      shared: delta.open.length,
      baselineOnly: delta.fixed.length,
      ocrOnly: delta.added.length,
    },
  }
}
