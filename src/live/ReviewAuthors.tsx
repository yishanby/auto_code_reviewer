import { CodeXml, Workflow } from 'lucide-react'
import { autoReviews, canComment, currentReview, manualReviewReason, reviewAuthorKey, reviewRequest, type ReviewRuleAction, type WorkItem } from '../../shared/model'
import type { ModelCheck, ReviewPass } from '../../shared/review'
import { AddReviewRule, ReviewRules, type RuleSource } from '../ReviewRules'
import { findProject, jobFor, useLive } from './client'
import { Initials } from './Common'

export function reviewAuthors(items: WorkItem[], byProject = false) {
  const authors = new Map<string, WorkItem>()
  for (const item of items) {
    const author = reviewAuthorKey(item)
    if (!author) continue
    const key = byProject ? `${item.project}:${author}` : author
    const current = authors.get(key)
    if (!current || current.closed && !item.closed || !!current.closed === !!item.closed && current.updated < item.updated) authors.set(key, item)
  }
  return authors
}

export function authorLabel(item: WorkItem) {
  const account = item.authorAccount || item.authorId
  return account && account.toLowerCase() !== item.author.toLowerCase() ? `${item.author} (${account})` : item.author
}

function useRuleActions() {
  const { post } = useLive()
  const change = async (project: string, author: string, action: ReviewRuleAction, passes?: ReviewPass[]) => !!await post('review-rules', { project, author, action, passes },
    action === 'configure' ? '已保存分工，下次评审生效' : action === 'enable' ? '已开启自动评审，正在同步该仓库的开放 PR' : action === 'disable' ? '已关闭这条自动评审规则' : '已删除规则，评审历史已保留')
  return { change, testModels: (passes: ReviewPass[]) => post<ModelCheck[]>('review-models/test', passes) }
}

function useReviewRules() {
  const { data, busy, go } = useLive()
  const actions = useRuleActions()
  const authors = [...reviewAuthors(data.items, true).values()]
  const sources: RuleSource[] = data.projects.filter(repo => repo.platform !== 'local').map(repo => ({
    id: repo.id, name: repo.slug, provider: repo.platform === 'github' ? 'GitHub' : 'Azure DevOps', enabled: repo.enabled, canComment: canComment(repo.mode),
    authors: authors.filter(item => item.project === repo.id).map(item => ({ value: reviewAuthorKey(item), label: authorLabel(item) }))
      .sort((left, right) => left.label.localeCompare(right.label)),
  }))
  return { sources, rules: data.settings.reviewRules, claude: data.diagnostics.claude, busy, ...actions, connect: () => go('repos') }
}

export function PrReviewRule({ item, compact }: { item: WorkItem; compact?: boolean }) {
  const { data, busy, go } = useLive()
  const actions = useRuleActions()
  const author = reviewAuthorKey(item)
  const repo = findProject(data, item)
  if (!author || !repo?.enabled || item.closed) return null
  const source: RuleSource = {
    id: repo.id, name: repo.slug, provider: repo.platform === 'github' ? 'GitHub' : 'Azure DevOps', enabled: repo.enabled,
    canComment: canComment(repo.mode), authors: [{ value: author, label: authorLabel(item) }],
  }
  return <AddReviewRule sources={[source]} rules={data.settings.reviewRules} claude={data.diagnostics.claude} busy={busy} {...actions} connect={() => go('repos')}
    compact={compact} target={{ project: repo.id, author, number: item.number }} />
}

export function AuthorReview({ item, detail }: { item: WorkItem; detail?: boolean }) {
  const { data, busy, post } = useLive()
  const author = reviewAuthorKey(item)
  const repo = findProject(data, item)
  const enabled = autoReviews(item, data.settings)
  const job = jobFor(data, item)
  const manual = detail && !manualReviewReason(item, repo) && item.state !== 'failed' && !(job?.state === 'cancelled' && job.head === item.head)
  if (!author && !manual) return null
  return <div className={`author-review ${enabled ? 'enabled' : ''}`}>
    {author && <>
      <Initials name={item.author} />
      <div className="author-context"><strong>{authorLabel(item)}</strong><span>{repo?.slug} · 仅此仓库的现有及后续 PR</span></div>
      <PrReviewRule item={item} />
    </>}
    {manual && <button className="btn small" disabled={busy} title="只评审当前版本，不更改自动评审规则" onClick={() => post('review-once', reviewRequest(item), '已加入本次评审队列')}><CodeXml size={15} />{currentReview(item) ? '重新评审' : '评审一次'}</button>}
  </div>
}

export function AuthorSummary({ author }: { author?: WorkItem }) {
  const { go } = useLive()
  const props = useReviewRules()
  const selected = author && reviewAuthorKey(author)
  const sources = selected ? props.sources.map(source => ({ ...source, authors: source.authors.filter(option => option.value === selected) })).filter(source => source.authors.length) : props.sources
  const count = props.rules.filter(rule => rule.enabled && (!selected || rule.author === selected)).length
  return <div className="author-summary">
    <Workflow size={15} />
    <button className="link" onClick={() => go('rules')}>{count ? `已开启 ${count} 条自动评审规则` : '自动评审已关闭'}</button>
    <span className="author-tip">{author ? `${authorLabel(author)} · ${sources.length} 个仓库` : '选择创建人后可按仓库开启'}</span>
    <AddReviewRule {...props} sources={sources} />
  </div>
}

export function AuthorSettings() {
  return <ReviewRules {...useReviewRules()} />
}
