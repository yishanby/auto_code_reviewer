import { z } from 'zod'
import { batchApprovalBlocker, canReviewComment, currentReview, type ApprovalPrompt, type Project, type Settings, type WorkItem } from '../shared/model'
import { identity } from './auth'
import { transport, type Transport } from './providers/api'
import { Store } from './store'
import { InputError, randomId } from './system'

type ApprovalState = { actor: string; actorId: string; head: string; approved: boolean }
type ApiFactory = (project: Project, settings: Settings) => Transport
interface Ticket extends ApprovalPrompt { actorId: string; reference: string; project: string; target: string; batchJob?: string }
const person = z.object({ id: z.string(), displayName: z.string().optional(), uniqueName: z.string().optional(), vote: z.number().optional() })
const githubUser = z.object({ login: z.string(), type: z.string().optional() })

function endpoints(project: Project, item: WorkItem) {
  const [owner, team, repo] = project.slug.split('/').map(encodeURIComponent)
  return { owner, github: `/repos/${owner}/${team}/pulls/${item.number}`, azure: `/${owner}/${team}/_apis/git/repositories/${repo}/pullrequests/${item.number}` }
}

async function inspect(project: Project, item: WorkItem, api: Transport, batch: boolean): Promise<ApprovalState> {
  const { owner, github, azure } = endpoints(project, item)
  if (project.platform === 'github') {
    const [self, remote] = await Promise.all([api('/user'), api(github)])
    const actor = githubUser.parse(self)
    const active = z.object({ state: z.string(), draft: z.boolean().optional(), user: githubUser, head: z.object({ sha: z.string() }), base: z.object({ ref: z.string() }) }).parse(remote)
    if (actor.type === 'Bot' || actor.login.endsWith('[bot]')) throw new InputError('请使用个人身份在原平台批准，不能通过机器人账号批准。')
    if (actor.login.toLowerCase() === active.user.login.toLowerCase()) throw new InputError('不能批准自己创建的 PR。')
    if (active.state !== 'open' || active.draft || batch && active.draft !== false || active.base.ref !== item.target) throw new InputError('PR 未确认已发布、已关闭或更改了目标分支。', 409)
    let approved = false
    for (let page = 1; page <= 15; page++) {
      const reviews = z.array(z.object({ user: githubUser.nullish(), state: z.string(), commit_id: z.string().nullish() })).parse(await api(`${github}/reviews?per_page=100&page=${page}`))
      for (const review of reviews) {
        if (review.user?.login.toLowerCase() !== actor.login.toLowerCase()) continue
        if (review.state === 'APPROVED') approved = review.commit_id === active.head.sha
        if (review.state === 'DISMISSED' || review.state === 'CHANGES_REQUESTED') approved = false
      }
      if (reviews.length < 100) break
      if (page === 15) throw new InputError('审批记录过多，请在 GitHub 确认。')
    }
    return { actor: actor.login, actorId: actor.login, head: active.head.sha, approved }
  }
  const [account, remote] = await Promise.all([api(`/${owner}/_apis/connectionData?connectOptions=1&api-version=7.1-preview.1`), api(`${azure}?api-version=7.1`)])
  const access = z.object({ authenticatedUser: person, authorizedUser: person.optional() }).parse(account)
  const actor = access.authorizedUser ?? access.authenticatedUser
  const active = z.object({ status: z.string(), isDraft: z.boolean().optional(), createdBy: person, reviewers: z.array(person).default([]),
    lastMergeSourceCommit: z.object({ commitId: z.string() }), targetRefName: z.string() }).parse(remote)
  if (active.createdBy.id.toLowerCase() === actor.id.toLowerCase()) throw new InputError('不能批准自己创建的 PR。')
  if (active.status !== 'active' || active.isDraft || batch && active.isDraft !== false || active.targetRefName !== `refs/heads/${item.target}`) throw new InputError('PR 未确认已发布、已关闭或更改了目标分支。', 409)
  const approved = active.reviewers.some(row => row.id.toLowerCase() === actor.id.toLowerCase() && (row.vote || 0) >= 5)
  return { actorId: actor.id, actor: actor.displayName || actor.uniqueName || actor.id, head: active.lastMergeSourceCommit.commitId, approved }
}

export class ManualApprovals {
  private tickets = new Map<string, Ticket>()
  private submitting = new Set<string>()
  constructor(private readonly store: Store, private readonly apiFor: ApiFactory = transport) {}

  private work(id: string, head: string, batchJob?: string) {
    const item = this.store.get('item', id)
    const project = item && this.store.get('project', item.project)
    if (!item || !project?.enabled || project.platform === 'local' || item.platform !== project.platform || !currentReview(item)) throw new InputError('只能批准已完成当前版本评审的他人开放 PR。', 409)
    if (item.head !== head) throw new InputError('提交已变更，请先查看最新评审。', 409)
    if (!canReviewComment(project)) throw new InputError('当前项目未授权远端评审操作，请到原平台批准。', 403)
    if (item.myApproval === 'approved') throw new InputError('当前账号已批准。', 409)
    if (batchJob) {
      const reason = batchApprovalBlocker(item, project, this.store.settings)
      if (reason || item.lastJob !== batchJob) throw new InputError(reason || '评审轮次已变化，请重新选择。', 409)
    }
    const reference = identity(project, this.store.settings)
    return { item, project, reference }
  }

  private async check(id: string, head: string, batchJob?: string) {
    const first = this.work(id, head, batchJob)
    const api = this.apiFor(first.project, this.store.settings)
    const state = await inspect(first.project, first.item, api, !!batchJob)
    const { item, project, reference } = this.work(id, head, batchJob)
    if (first.reference !== reference || state.head !== head || first.item.lastJob !== item.lastJob ||
      first.item.target !== item.target || first.project.id !== project.id ||
      project.viewer && state.actorId.toLowerCase() !== project.viewer.toLowerCase()) throw new InputError('最新提交、评审或账号有变化，已停止批准，请先同步。', 409)
    if (state.approved) {
      this.record(item, state, '已从平台确认批准状态')
      throw new InputError('平台已记录你的批准，未重复提交。', 409)
    }
    return { item, project, reference, state, api }
  }

  private record(item: WorkItem, state: ApprovalState, text: string) {
    const latest = this.store.get('item', item.id)
    if (!latest || latest.head !== state.head || latest.closed) throw new InputError('PR 在投票时发生变更，请到原平台核对。', 409)
    this.store.transaction(() => {
      this.store.put('item', { ...latest, myApproval: 'approved', approvals: [...new Set([...latest.approvals, state.actor])],
        requested: latest.requested.filter(user => user.toLowerCase() !== state.actor.toLowerCase()) })
      this.store.message(item.session, 'event', `${state.actor} · ${text}`, state.head)
    })
  }

  async prepare(value: unknown): Promise<ApprovalPrompt> {
    const { item: id, head, batchJob } = z.object({
      item: z.string(), head: z.string().regex(/^[a-f0-9]{40,64}$/i), batchJob: z.string().min(1).max(64).optional(),
    }).strict().parse(value)
    const { item, project, reference, state } = await this.check(id, head, batchJob)
    for (const [key, old] of this.tickets) if (old.expires < Date.now() || old.item === id) this.tickets.delete(key)
    const prompt = { ticket: randomId(), item: id, head, job: item.lastJob, actor: state.actor, expires: Date.now() + 60000 }
    this.tickets.set(prompt.ticket, { ...prompt, actorId: state.actorId, project: project.id, reference, target: item.target, batchJob })
    return prompt
  }

  async confirm(value: unknown) {
    const data = z.object({ ticket: z.string().uuid(), item: z.string(), head: z.string() }).strict().parse(value)
    const ticket = this.tickets.get(data.ticket)
    this.tickets.delete(data.ticket)
    if (!ticket || ticket.item !== data.item || ticket.head !== data.head || ticket.expires <= Date.now()) throw new InputError('确认已失效，请重新点击 Approve。', 409)
    if (this.submitting.has(data.item)) throw new InputError('正在提交批准。', 409)
    this.submitting.add(data.item)
    try {
      const { item, project, state, api, reference } = await this.check(data.item, data.head, ticket.batchJob)
      if (ticket.actorId !== state.actorId || ticket.reference !== reference || ticket.project !== project.id || ticket.target !== item.target ||
        ticket.job !== item.lastJob || ticket.expires <= Date.now()) throw new InputError('身份或版本已改变，请重新确认。', 409)
      const { github, azure } = endpoints(project, item)
      if (project.platform === 'github') {
        const vote = z.object({ state: z.literal('APPROVED'), commit_id: z.string(), user: githubUser }).parse(await api(`${github}/reviews`, { event: 'APPROVE', commit_id: ticket.head }))
        if (vote.commit_id !== ticket.head || vote.user.login.toLowerCase() !== ticket.actorId.toLowerCase()) throw new InputError('平台回执与确认信息不一致，请查看 GitHub。')
      } else {
        const vote = person.parse(await api(`${azure}/reviewers/${encodeURIComponent(ticket.actorId)}?api-version=7.1`, { vote: 10 }, 'PUT'))
        if (vote.id !== ticket.actorId || vote.vote !== 10) throw new InputError('ADO 没有确认本次投票。')
        const latest = z.object({ lastMergeSourceCommit: z.object({ commitId: z.string() }) }).parse(await api(`${azure}?api-version=7.1`))
        if (latest.lastMergeSourceCommit.commitId !== ticket.head) throw new InputError('ADO 在投票期间收到新提交，请核对原平台。', 409)
      }
      this.record(item, state, '已手动批准当前 PR')
    } finally { this.submitting.delete(data.item) }
  }
}
