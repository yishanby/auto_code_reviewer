import { autoReviews, legacyReviewEntry, openFindings, recentReviewActivity, resolvedFindings, reviewBlocker, reviewToken, reviewWindowDays, type Comment, type Finding, type FindingResolution, type ReviewFlightEval, type ReviewHistoryEntry, type Settings, type TaskRun, type WorkItem } from '../shared/model'
import { reviewerName, type ReviewReport } from '../shared/review'
import type { AssistantOutput } from './codex'
import type { PlatformClient } from './providers/api'
import { assertHead, once } from './publish'
import type { Store } from './store'
import { hash } from './system'

const markerPattern = /<!--\s*reviewflow:([a-f0-9]{24})\s*-->/i

export function findingMarker(itemId: string, token: string, index: number) {
  return hash(`review:${itemId}:${token}:finding:${index}`).slice(0, 24)
}

function commentResolution(comment: Comment): FindingResolution | undefined {
  if (!comment.resolved) return undefined
  if (comment.threadStatus && comment.threadStatus !== 'active' && comment.threadStatus !== 'pending') return comment.threadStatus
  return 'resolved'
}

export function syncFindingResolutions(item: WorkItem, comments: Comment[] = item.comments): Pick<WorkItem, 'findings' | 'reviewHistory' | 'note'> {
  if (item.kind !== 'review' || !item.findings?.length || !comments.length) {
    return { findings: item.findings, reviewHistory: item.reviewHistory, note: item.note }
  }
  const byMarker = new Map<string, { resolved: boolean; resolution?: FindingResolution; thread?: string; link?: string }>()
  for (const comment of comments) {
    const trimmed = comment.body.trimStart()
    if (!/^\[ReviewFlow\]/i.test(trimmed)) continue
    const match = markerPattern.exec(comment.body)
    if (!match) continue
    const id = match[1].toLowerCase()
    if (byMarker.has(id)) continue
    byMarker.set(id, {
      resolved: comment.resolved,
      resolution: commentResolution(comment),
      thread: comment.thread || undefined,
      link: comment.link,
    })
  }
  if (!byMarker.size) return { findings: item.findings, reviewHistory: item.reviewHistory, note: item.note }
  const token = item.reviewed || reviewToken(item)
  let matchedCount = 0
  const findings: Finding[] = item.findings.map((finding, index) => {
    const markerId = (finding.marker || findingMarker(item.id, token, index)).toLowerCase()
    const remote = byMarker.get(markerId)
    if (!remote) return finding
    matchedCount++
    const next: Finding = {
      ...finding,
      marker: markerId,
      resolved: remote.resolved,
      ...(remote.thread ? { thread: remote.thread } : {}),
      ...(remote.link ? { link: remote.link } : {}),
    }
    if (remote.resolved) next.resolution = remote.resolution ?? 'resolved'
    else delete next.resolution
    return next
  })
  if (!matchedCount) return { findings: item.findings, reviewHistory: item.reviewHistory, note: item.note }
  let reviewHistory = item.reviewHistory
  if (reviewHistory?.length) {
    const historyIndex = reviewHistory.findLastIndex(entry => entry.state === 'done' && entry.token === token && entry.findings.length === findings.length)
    if (historyIndex >= 0) {
      reviewHistory = reviewHistory.map((entry, idx) => idx === historyIndex ? { ...entry, findings } : entry)
    }
  }
  let note = item.note
  if (item.state === 'done') {
    const open = openFindings({ findings }).length
    const resolved = resolvedFindings({ findings }).length
    if (open === 0 && resolved > 0) note = `${resolved} 条评审建议已全部解决`
    else if (resolved > 0) note = `${open} 条待解决 · ${resolved} 条已解决`
    else if (/已全部解决|待解决/.test(note)) note = `${findings.length} 条评审建议已发布`
  }
  return { findings, reviewHistory, note }
}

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

export function addedLines(diff: string, targets: Set<string>) {
  const added = new Set<string>()
  let file = ''
  let line = 0
  for (const row of diff.split(/\r?\n/)) {
    if (row.startsWith('diff --git ')) { file = ''; line = 0 }
    else if (!line && row.startsWith('+++ b/')) file = row.slice(6).replace(/\t$/, '')
    else if (row.startsWith('@@ ')) line = Number(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row)?.[1] ?? 0)
    else if (line && (row.startsWith('+') || row.startsWith(' '))) {
      if (file && row.startsWith('+') && targets.has(`${file}:${line}`)) added.add(`${file}:${line}`)
      line++
    }
  }
  return added
}

export function stripCodeSpans(text: string) {
  const withoutFences = text.replace(/(^|\r?\n)[ \t]*(`{3,}|~{3,})[^\r\n]*\r?\n[\s\S]*?\r?\n[ \t]*\2[ \t]*(?=\r?\n|$)/g, '$1 ')
  let out = ''
  let i = 0
  while (i < withoutFences.length) {
    if (withoutFences[i] !== '`') {
      out += withoutFences[i++]
      continue
    }
    let ticks = 0
    while (i + ticks < withoutFences.length && withoutFences[i + ticks] === '`') ticks++
    let cursor = i + ticks
    let closed = -1
    while (cursor < withoutFences.length) {
      if (withoutFences[cursor] !== '`') { cursor++; continue }
      let run = 0
      while (cursor + run < withoutFences.length && withoutFences[cursor + run] === '`') run++
      if (run === ticks) { closed = cursor + run; break }
      cursor += run
    }
    if (closed > 0) {
      out += ' '
      i = closed
    } else {
      out += withoutFences.slice(i, i + ticks)
      i += ticks
    }
  }
  return out
}

export function isEnglishProse(text: string) {
  const prose = stripCodeSpans(text)
  return /[A-Za-z]/.test(prose) && !/(?!\p{Script=Latin})\p{Letter}/u.test(prose)
}

function reviewComments(output: AssistantOutput, diff: string) {
  const summary = output.findings.length === 1 && !output.findings[0].reviewers ? output.summary : ''
  const prose = output.findings.map(finding => finding.text)
  if (summary) prose.push(summary)
  if (prose.some(text => !isEnglishProse(text))) {
    throw new Error('评审内容不符合英文发布要求，未发送评论。请重新评审。')
  }
  const targets = output.findings.map(({ file, line }) => ({ file: file.replaceAll('\\', '/').replace(/^\.\//, ''), line }))
  const added = addedLines(diff, new Set(targets.map(({ file, line }) => `${file}:${line}`)))
  return output.findings.map((finding, index) => {
    const target = targets[index]
    const location = added.has(`${target.file}:${target.line}`) ? target : undefined
    const body = ['[ReviewFlow] Code Review', summary, `**${finding.priority}** \`${finding.file}:${finding.line}\` ${finding.text}`].filter(Boolean).join('\n\n').slice(0, 18000)
    return { body, location }
  })
}

interface ReviewContext {
  store: Store
  item: WorkItem
  job?: Pick<TaskRun, 'id' | 'automatic'>
  client?: Pick<PlatformClient, 'checkHead' | 'review' | 'waitForQuota'>
  diff?: string
  signal?: AbortSignal
  commenting: boolean
  engine?: 'native' | 'ocr' | 'flight'
  flightEval?: ReviewFlightEval
  stage: (name: string) => void
  assertCurrent: () => void
  refresh: () => void
}

function appendHistory(store: Store, item: WorkItem, entry: Omit<ReviewHistoryEntry, 'round' | 'previousHead'>): ReviewHistoryEntry[] {
  const history = [...(item.reviewHistory ?? [])]
  const legacy = legacyReviewEntry(item, item.lastJob ? store.get('run', item.lastJob)?.finished : undefined)
  if (legacy) history.push(legacy)
  const previousDone = [...history].reverse().find(record => record.state === 'done')
  const round = Math.max((history.at(-1)?.round ?? 0) + 1, history.length ? 0 : (item.reviewRound ?? 0) + 1)
  history.push({
    ...entry,
    round,
    previousHead: previousDone && previousDone.head && previousDone.head !== entry.head ? previousDone.head : undefined,
  })
  return history.slice(-50)
}

export async function completeReview({ store, item, job, client, commenting, engine, flightEval, stage, assertCurrent, refresh, diff = '', signal }: ReviewContext,
  result: AssistantOutput, reports?: ReviewReport[]) {
  if (item.kind !== 'review') throw new Error('只能评审他人 PR 或本地变更。')
  const token = reviewToken(item)
  const patch = { reviewReports: reports, findings: result.findings, ...(flightEval ? { flightEval } : {}) }
  const failures = reports?.filter(report => report.state === 'failed')
  if (failures?.length) {
    const note = `${failures.map(reviewerName).join('、')} 评审失败，未发布或生成待批准标识。${failures[0].summary}`
    const reviewHistory = appendHistory(store, item, {
      token, head: item.head, base: item.base, finished: Date.now(), state: 'failed', note,
      summary: result.summary, findings: result.findings, reports, published: false, automatic: job?.automatic, job: job?.id,
      ...(engine ? { engine } : {}), ...(flightEval ? { flightEval } : {}),
    })
    return { state: 'failed' as const, note, patch: { ...patch, reviewHistory } }
  }
  async function verifyHead() {
    if (!client) return
    await client.waitForQuota?.(signal)
    assertCurrent()
    try { await assertHead(client, item) } catch (error) {
      assertCurrent()
      refresh()
      throw error
    }
    assertCurrent()
  }
  if (client) {
    stage('核对 PR 最新提交')
    await verifyHead()
  }
  if (result.question) return { state: 'waiting' as const, patch }
  const summary = [result.summary, ...result.findings.map(finding => `${finding.priority} · ${finding.file}:${finding.line} — ${finding.text}`)].join('\n\n')
  store.message(item.session, 'codex', summary, item.head)
  let published = false
  let finalFindings = result.findings
  if (client && commenting && result.findings.length) {
    const comments = reviewComments(result, diff)
    // Keep the old revision receipt so a previously published summary is never replayed as individual threads.
    const key = `review:${item.id}:${token}`
    const id = hash(key)
    const previous = store.get('publication', id)
    const plan = hash(JSON.stringify(comments))
    finalFindings = result.findings.map((finding, index) => ({ ...finding, marker: findingMarker(item.id, token, index) }))
    if (previous?.state === 'sent') {
      const note = '本版本已有评审评论，未重复发布'
      const reviewHistory = appendHistory(store, item, {
        token, head: item.head, base: item.base, finished: Date.now(), state: 'done', note,
        summary: result.summary, findings: finalFindings, reports, published: true, automatic: job?.automatic, job: job?.id,
        ...(engine ? { engine } : {}), ...(flightEval ? { flightEval } : {}),
      })
      return { state: 'done' as const, note, patch: { ...patch, findings: finalFindings, reviewed: token, summary: result.summary, reviewHistory } }
    }
    if (previous && previous.plan !== plan) throw new Error('上次发布结果未确认或评审内容已变化，请先核对平台评论。')
    for (const [index, { body, location }] of comments.entries()) {
      const commentKey = `${key}:finding:${index}`
      if (store.get('publication', hash(commentKey))?.state === 'sent') continue
      stage(`发布评审建议 ${index + 1}/${comments.length}`)
      if (index) await verifyHead()
      await client.waitForQuota?.(signal)
      assertCurrent()
      if (!previous && index === 0) store.put('publication', { id, state: 'sending', plan })
      await once(store, commentKey, marker => client.review(item, `${body}\n\n${marker}`, location))
      assertCurrent()
    }
    store.put('publication', { id, state: 'sent' })
    published = true
  }
  const note = finalFindings.length ? `${finalFindings.length} 条评审建议${commenting ? '已发布' : ' · 仅本地'}` : 'No findings'
  const reviewHistory = appendHistory(store, item, {
    token, head: item.head, base: item.base, finished: Date.now(), state: 'done', note,
    summary: result.summary, findings: finalFindings, reports, published, automatic: job?.automatic, job: job?.id,
    ...(engine ? { engine } : {}), ...(flightEval ? { flightEval } : {}),
  })
  return { state: 'done' as const, note, patch: { ...patch, findings: finalFindings, reviewed: token, summary: result.summary, reviewHistory } }
}
