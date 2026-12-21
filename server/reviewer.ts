import { autoReviews, recentReviewActivity, reviewBlocker, reviewToken, reviewWindowDays, type Settings, type WorkItem } from '../shared/model'
import { reviewerName, type ReviewReport } from '../shared/review'
import type { AssistantOutput } from './codex'
import type { PlatformClient } from './providers/api'
import { assertHead, once } from './publish'
import type { Store } from './store'

export function reviewSkipReason(item: WorkItem, settings: Settings) {
  const blocker = reviewBlocker(item)
  if (blocker) return blocker
  if (!autoReviews(item, settings)) return item.platform === 'local' ? '未开启本地自动评审' : '该仓库未开启此作者的自动评审'
  if (settings.onlyAutoReviews && item.platform !== 'local' && !recentReviewActivity(item)) {
    return item.lastCommitAt === undefined ? '等待确认 PR 提交时间' : `近 ${reviewWindowDays} 天未创建或提交代码`
  }
  return ''
}

export function queueReview(store: Store, item: WorkItem, trial: boolean) {
  if (item.kind !== 'review' || item.state === 'queued') return
  const token = reviewToken(item)
  if (item.reviewed === token && Array.isArray(item.findings)) return
  store.enqueue(item, 'review', item.reviewRound ? `${token}:${item.reviewRound}` : token, '', !trial)
}

function reviewBody(output: AssistantOutput) {
  const count = output.findings.length
  const summary = output.findings.some(finding => finding.reviewers) ? `${count} review finding${count === 1 ? '' : 's'}` : output.summary
  // Check only published prose, not file paths or localized panel labels.
  for (const text of [summary, ...output.findings.map(finding => finding.text)]) {
    if (!/[A-Za-z]/.test(text) || /(?!\p{Script=Latin})\p{Letter}/u.test(text)) {
      throw new Error('评审内容不符合英文发布要求，未发送评论。请重新评审。')
    }
  }
  return ['[ReviewFlow] Code Review', summary, ...output.findings.map(finding => `- **${finding.priority}** \`${finding.file}:${finding.line}\` ${finding.text}`)].join('\n\n').slice(0, 18000)
}

interface ReviewContext {
  store: Store
  item: WorkItem
  client?: Pick<PlatformClient, 'checkHead' | 'review'>
  commenting: boolean
  stage: (name: string) => void
  assertCurrent: () => void
  refresh: () => void
}

export async function completeReview({ store, item, client, commenting, stage, assertCurrent, refresh }: ReviewContext,
  result: AssistantOutput, reports?: ReviewReport[]) {
  if (item.kind !== 'review') throw new Error('只能评审他人 PR 或本地变更。')
  const patch = { reviewReports: reports, findings: result.findings }
  const failures = reports?.filter(report => report.state === 'failed')
  if (failures?.length) {
    const note = `${failures.map(reviewerName).join('、')} 评审失败，未发布或生成待批准标识。${failures[0].summary}`
    return { state: 'failed' as const, note, patch }
  }
  if (client) {
    stage('核对 PR 最新提交')
    try { await assertHead(client, item) } catch (error) {
      assertCurrent()
      refresh()
      throw error
    }
    assertCurrent()
  }
  if (result.question) return { state: 'waiting' as const, patch }
  const summary = [result.summary, ...result.findings.map(finding => `${finding.priority} · ${finding.file}:${finding.line} — ${finding.text}`)].join('\n\n')
  store.message(item.session, 'codex', summary, item.head)
  const token = reviewToken(item)
  if (client && commenting && result.findings.length) {
    const body = reviewBody(result)
    await once(store, `review:${item.id}:${token}`, marker => client.review(item, `${body}\n\n${marker}`))
    assertCurrent()
  }
  const note = result.findings.length ? `${result.findings.length} 条评审建议${commenting ? '已发布' : ' · 仅本地'}` : 'No findings'
  return { state: 'done' as const, note, patch: { ...patch, reviewed: token, summary: result.summary } }
}
