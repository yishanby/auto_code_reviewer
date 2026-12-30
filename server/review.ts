import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Finding } from '../shared/model'
import { normalizeReviewPass, planIssue, reviewFocusLabel, reviewerName, type ModelCheck, type ReviewPass, type ReviewReport } from '../shared/review'
import { localCodex, type Assistant, type AssistantOutput } from './codex'
import { localClaude } from './claude'
import { initialize } from './providers/api'
import { messageOf } from './system'

export function localAssistant(home: string): Assistant {
  const codex = localCodex(home)
  return request => request.pass?.reviewer === 'opus' ? localClaude(request) : codex(request)
}

export async function checkReviewModels(assistant: Assistant, passes: ReviewPass[], signal: AbortSignal): Promise<ModelCheck[]> {
  const cwd = mkdtempSync(join(tmpdir(), 'reviewflow-model-check-'))
  const item = initialize('test', { id: 'test', platform: 'local' }, 'review', 0)
  const patch = 'diff --git a/sample.ts b/sample.ts\n@@ -1 +1 @@\n-export const total = 2 + 2\n+export const total = 4\n'
  try {
    return await Promise.all(passes.map(async rawPass => {
      const pass = normalizeReviewPass(rawPass)
      try {
        await assistant({ item, pass, patch, cwd, signal, probe: true, kind: 'review', writable: false, history: [], comments: [],
          instruction: 'Connection probe only. Return a brief structured JSON result based solely on the sample diff without calling any tools.', onStage() {}, onThread() {} })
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
  for (const [index, result] of results.entries()) {
    if (!result) continue
    const pass = normalized[index]
    if (result.question) {
      questions.push(`${reviewerName(pass)}：${result.question}`)
      choices = result.choices
    }
    for (const finding of result.findings) findings.push({ ...finding, reviewers: [pass.reviewer] })
  }
  return {
    summary: reports.map(report => `${reviewerName(report)} · ${reviewFocusLabel(report.focus)}：${report.state === 'failed' ? '评审失败' : report.summary}`).join('\n\n'),
    findings: findings.sort((left, right) => left.priority.localeCompare(right.priority)),
    question: questions.join('\n'), choices: questions.length === 1 ? choices : [], decisions: [],
  }
}
