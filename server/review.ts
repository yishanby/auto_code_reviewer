import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Finding } from '../shared/model'
import { planIssue, reviewFocus, reviewerName, type ModelCheck, type ReviewPass, type ReviewReport } from '../shared/review'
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
    return await Promise.all(passes.map(async pass => {
      try {
        await assistant({ item, pass, patch, cwd, signal, probe: true, kind: 'review', writable: false, history: [], comments: [],
          instruction: '这是连接测试。仅依据给出的示例 diff 返回简短的结构化结果，不调用任何工具。', onStage() {}, onThread() {} })
        return pass
      } catch (error) {
        return { ...pass, error: signal.aborted ? '检测超时或已取消，请重试。' : messageOf(error) }
      }
    }))
  } finally { rmdirSync(cwd) }
}

function findingKey(finding: Finding) {
  const file = finding.file.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  const text = finding.text.trim().replace(/\s+/g, ' ').replace(/[。.]+$/, '')
  return JSON.stringify([file, finding.line, text])
}

export async function reviewPanel(passes: ReviewPass[], run: (pass: ReviewPass) => Promise<AssistantOutput>, progress: (reports: ReviewReport[]) => void): Promise<AssistantOutput> {
  const issue = planIssue(passes)
  if (issue) throw new Error(issue)
  const reports: ReviewReport[] = passes.map(pass => ({ ...pass, state: 'running', summary: '', count: 0 }))
  progress([...reports])
  const results = await Promise.all(passes.map(async (pass, index) => {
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
  const distinct = new Map<string, Finding>()
  const questions: string[] = []
  let choices: string[] = []
  for (const [index, result] of results.entries()) {
    if (!result) continue
    const pass = passes[index]
    if (result.question) {
      questions.push(`${reviewerName(pass)}：${result.question}`)
      choices = result.choices
    }
    for (const finding of result.findings) {
      const key = findingKey(finding)
      const existing = distinct.get(key)
      if (!existing) distinct.set(key, { ...finding, reviewers: [pass.reviewer] })
      else {
        if (existing.priority > finding.priority) existing.priority = finding.priority
        if (!existing.reviewers?.includes(pass.reviewer)) existing.reviewers?.push(pass.reviewer)
      }
    }
  }
  return {
    summary: reports.map(report => `${reviewerName(report)} · ${reviewFocus[report.focus]}：${report.state === 'failed' ? '评审失败' : report.summary}`).join('\n\n'),
    findings: [...distinct.values()].sort((left, right) => left.priority.localeCompare(right.priority)),
    question: questions.join('\n'), choices: questions.length === 1 ? choices : [], decisions: [],
  }
}
