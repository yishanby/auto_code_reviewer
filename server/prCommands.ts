import { z } from 'zod'
import { canComment, currentReview, needsApproval, reviewAuthorKey, reviewAuthors, reviewRequest, visibleInReviewList, type Project, type Settings, type WorkItem } from '../shared/model'
import { identity } from './auth'
import type { Service } from './service'
import { hash, InputError, randomId } from './system'

const id = z.string().min(1).max(240)
const version = z.string().length(64)
const target = { item: id, version }
const offset = z.number().int().nonnegative().default(0)
const confirmation = { version, confirm: z.literal(true) }
const ruleCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('rules') }),
  z.strictObject({ action: z.literal('targets'), offset }),
  z.strictObject({ action: z.literal('local-rule'), enabled: z.boolean(), ...confirmation }),
  z.strictObject({ action: z.literal('rule'), operation: z.enum(['enable', 'disable', 'delete', 'configure']),
    project: id, author: id, plan: z.string().min(1).max(4096).optional(), ...confirmation }),
])
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('azure-add'), project: id, repository: id, mode: id, emails: z.array(id).min(1).max(50),
    plan: z.string().min(1).max(4096), confirm: z.literal(true) }),
  z.strictObject({ action: z.literal('list'), kind: z.enum(['review', 'mine']), offset }),
  z.strictObject({ action: z.literal('show'), item: id }),
  z.strictObject({ action: z.literal('review'), ...target }),
  z.strictObject({ action: z.literal('recheck'), ...target, comment: id }),
  z.strictObject({ action: z.literal('job'), job: id }),
  ...ruleCommand.options,
])
export type PrCommand = z.input<typeof command>

function overview(item: WorkItem, repository: string) {
  const { id, kind, platform, project, number, title, author, url, head, target, draft, state, lastJob } = item
  return { id, kind, platform, project, repository, number, title, author, url, head, target, draft, state, lastJob, readyToSignOff: needsApproval(item) }
}

function versionOf(item: WorkItem) {
  const comments = item.kind === 'mine' ? item.comments.map(c => [c.id, c.thread, c.updated, c.body, c.resolved, c.incoming]) : undefined
  return hash(JSON.stringify([reviewRequest(item), item.kind, item.reviewRound, item.base, comments]))
}

function remoteRule(settings: Settings, repo: Project | undefined, project: string, author: string) {
  const saved = settings.reviewRules.find(rule => rule.project === project && rule.author === author)
  const scope = {
    project, repository: repo?.slug, platform: repo?.platform, projectEnabled: !!repo?.enabled, author,
    account: saved?.account, canComment: canComment(repo?.mode), exists: !!saved, enabled: !!saved?.enabled, passes: saved?.passes,
  }
  const version = hash(JSON.stringify([scope, repo?.mode, repo?.viewer, repo?.user, repo && identity(repo, settings)]))
  return { ...scope, version }
}

function localRule(settings: Settings, projects: Project[]) {
  const repositories = projects.filter(repo => repo.enabled && repo.platform === 'local').map(repo => ({ project: repo.id, repository: repo.slug }))
  const scope = { enabled: settings.autoReviewLocal, repositories }
  return { ...scope, version: hash(JSON.stringify(scope)) }
}

function manageRules(service: Service, input: z.output<typeof ruleCommand>) {
  const { store } = service
  const settings = store.settings
  const projects = store.rows('project')
  const repos = new Map(projects.map(repo => [repo.id, repo]))
  if (input.action === 'rules') {
    const rules = settings.reviewRules.map(({ project, author }) => remoteRule(settings, repos.get(project), project, author))
    return { rules, local: localRule(settings, projects), onlyAutoReviews: !!settings.onlyAutoReviews }
  }
  if (input.action === 'targets') {
    const authors = [...reviewAuthors(store.rows('item'), true).values()].filter(item => repos.get(item.project)?.enabled)
    const end = input.offset + 50
    const targets = authors.slice(input.offset, end).map(item => ({
      ...remoteRule(settings, repos.get(item.project), item.project, reviewAuthorKey(item)), displayName: item.author,
    }))
    return { targets, nextOffset: end < authors.length ? end : null }
  }
  if (input.action === 'local-rule') {
    const before = localRule(settings, projects)
    if (input.version !== before.version) throw new InputError('本地仓库或自动评审设置已变化，请重新读取规则。', 409)
    if (before.enabled !== input.enabled) service.settings({ ...settings, autoReviewLocal: input.enabled })
    return { local: localRule(store.settings, projects) }
  }
  const { project, author, operation, plan } = input
  const repo = repos.get(project)
  const before = remoteRule(settings, repo, project, author)
  if (input.version !== before.version) throw new InputError('仓库、权限或评审规则已变化，请重新读取规则。', 409)
  if (!before.exists && operation !== 'enable') throw new InputError('该作者没有已保存的规则。', 404)
  if (operation === 'configure' && plan === undefined) throw new InputError('请指定模型分工或 default。')
  if (plan !== undefined && operation !== 'configure' && operation !== 'enable') throw new InputError('停用或删除时不能指定模型分工。')
  if (plan === 'default' && operation !== 'configure') throw new InputError('请使用 configure 恢复默认模型。')
  const passes: unknown = plan && plan !== 'default' ? JSON.parse(plan) : undefined
  service.reviewRule({ project, author, action: operation, passes })
  return { rule: remoteRule(store.settings, repo, project, author) }
}

export function prCommand(service: Service, value: unknown) {
  const input = command.parse(value)
  const { store } = service
  if (input.action === 'azure-add') {
    const { project, repository, mode, emails, plan, confirm } = input
    return service.addAzureReviewers({ project, repository, mode, emails, passes: JSON.parse(plan), confirm })
  }
  if (input.action === 'rules' || input.action === 'targets' || input.action === 'rule' || input.action === 'local-rule') {
    return manageRules(service, input)
  }
  if (input.action === 'list') {
    const enabled = new Map(store.rows('project').filter(repo => repo.enabled).map(repo => [repo.id, repo.slug]))
    const settings = store.settings
    const items = store.rows('item').filter(item => item.kind === input.kind && !item.closed && enabled.has(item.project) && visibleInReviewList(item, settings))
    const end = input.offset + 50
    return { items: items.slice(input.offset, end).map(item => overview(item, enabled.get(item.project)!)), nextOffset: end < items.length ? end : null }
  }
  if (input.action === 'job') {
    const job = store.get('run', input.job)
    if (!job || job.kind !== 'review' && !job.focusComment) throw new InputError('未找到评审或复核作业。', 404)
    const item = store.get('item', job.item)
    const current = item && item.lastJob === job.id && item.head === job.head && !item.closed && item.kind === (job.focusComment ? 'mine' : 'review') ? item : undefined
    return {
      job: job.id, item: job.item, head: job.head, state: job.state, stage: job.stage, error: job.error,
      current: !!current, question: current?.question,
      result: job.focusComment ? store.resultMessage(job) : current && currentReview(current)
        ? { summary: current.summary, findings: current.findings } : undefined,
    }
  }
  const item = store.get('item', input.item)
  const project = item && store.get('project', item.project)
  if (!item || item.closed || (item.kind !== 'review' && item.kind !== 'mine') || !project?.enabled) {
    throw new InputError('未找到已启用仓库中的开放 PR 或本地比较。', 404)
  }
  const version = versionOf(item)
  if (input.action === 'show') {
    const author = reviewAuthorKey(item)
    return {
      ...overview(item, project.slug), version, note: item.note, question: item.question, detailsDeferred: !!item.detailsDeferred,
      rule: author ? remoteRule(store.settings, project, item.project, author) : undefined,
      checks: item.detailsDeferred ? undefined : item.checks, conflict: item.conflict,
      comments: item.kind === 'mine' ? item.comments.filter(c => c.incoming && !c.resolved)
        .map(({ id, author, body, location, decision }) => ({ id, author, body, location, decision })) : undefined,
      review: currentReview(item) ? { summary: item.summary, findings: item.findings } : undefined,
    }
  }
  if (input.version !== version) throw new InputError('PR、评论或作业已变化，请重新读取。', 409)
  if (input.action === 'review') {
    service.reviewOnce(reviewRequest(item), { localOnly: true })
  } else {
    const comment = item.comments.find(entry => entry.id === input.comment)
    if (!comment) throw new InputError('未找到指定评论。', 404)
    service.recheck({ item: item.id, head: item.head, comment: comment.id, updated: comment.updated, nonce: randomId() })
  }
  const job = store.get('item', item.id)?.lastJob
  if (!job || job === item.lastJob) throw new Error('未取得新作业编号，请核对工作台。')
  return { job, item: item.id, head: item.head }
}
