import { allowsWorkflow, buildStatus, canEdit, type Comment, type JobKind, type Project, type Settings, type WorkItem } from '../shared/model'
import type { AssistantOutput } from './codex'
import type { PlatformClient } from './providers/api'
import { assertHead, once } from './publish'
import type { Store } from './store'
import { hash } from './system'

const newComments = (item: WorkItem) => item.comments.filter(comment => comment.incoming && !comment.resolved && !comment.decision)
const commentToken = (comments: Comment[]) => hash(JSON.stringify(comments.map(comment => [comment.id, comment.updated, comment.body]).sort()))

export function localEditBlocker(item: WorkItem, project: Project) {
  if (item.kind !== 'mine' || item.closed || !project.enabled || !allowsWorkflow(project, 'mine') || item.project !== project.id) return '只能修改已开启管理的仓库中自己的开放 PR。'
  if (!canEdit(project.mode) || item.fork || item.draft) return '仓库未授权本地修改，或 PR 属于 fork 或草稿。'
  if (!item.head || !item.base || !item.source) return 'PR 缺少分支或提交信息，请等待同步。'
  if (item.question || ['running', 'queued', 'waiting'].includes(item.state)) return '请先完成当前 PR 的处理。'
  return ''
}

export function discussionToken(item: WorkItem, id: string) {
  const selected = item.comments.find(comment => comment.id === id && comment.incoming && !comment.resolved)
  if (!selected) return ''
  return commentToken(selected.thread ? item.comments.filter(comment => comment.thread === selected.thread) : [selected])
}

export function queueValidation(store: Store, item: WorkItem) {
  if (item.kind !== 'mine') return false
  const incoming = newComments(item)
  if (!incoming.length) return false
  store.enqueue(item, 'validate', `${item.head}:${commentToken(incoming)}`)
  return true
}

export function queueMaintenance(store: Store, item: WorkItem, project: Project, settings: Settings) {
  if (item.kind !== 'mine' || !allowsWorkflow(project, 'mine')) return
  if (project.ownership && !store.localClaim(item)) return
  if (settings.autoValidate && queueValidation(store, item)) return
  if (!canEdit(project.mode) || item.fork || !settings.autoFix || !item.conflict && buildStatus(item.checks) !== 'failed') return
  if (item.fixToken === item.head) {
    if (item.state !== 'queued' && item.state !== 'local') {
      const question = '已尝试自动修复，但平台检查仍未通过。请补充处理要求，我不会重复推送。'
      store.put('item', { ...item, state: 'waiting', question, note: '等待处理建议' })
      store.message(item.session, 'codex', question, item.head)
    }
    return
  }
  const details = item.conflict ? '存在合并冲突。只分析冲突并说明需要的决策，不执行 Git 合并。' : '构建失败。根据检查结果定位原因，在证据不足时先提问，不猜测。'
  store.enqueue(item, 'edit', `checks:${item.head}`, details)
}

export function validationBatch(item: WorkItem, kind: JobKind) {
  if (item.kind !== 'mine') return
  if (kind === 'validate') return newComments(item).slice(0, 20)
  if (kind === 'answer') {
    const deferred = item.comments.filter(comment => comment.deferred && comment.incoming && !comment.resolved)
    if (deferred.length) return deferred
  }
}

export function planResponse(comments: Comment[], result: AssistantOutput, allowFix: boolean) {
  const byId = new Map(result.decisions.map(entry => [entry.id, entry]))
  if (comments.some(comment => !byId.has(comment.id)) || byId.size !== comments.length || result.decisions.length !== comments.length) {
    throw new Error('评论判定不完整，未应用任何修改或发布回复。')
  }
  const decisions = comments.map(comment => {
    const decision = byId.get(comment.id)!
    return { ...comment, decision: decision.action, reason: decision.reason, reply: decision.reply, deferred: false }
  })
  const unclear = decisions.find(comment => comment.decision === 'ask')
  const question = result.question || (unclear ? unclear.reason || '请确认评审意见的处理方式。' : '')
  const fixes = decisions.filter(comment => comment.decision === 'fix')
  const instruction = !question && allowFix && fixes.length ? `只落实以下已验证的建议：${JSON.stringify(fixes.map(({ location, reason }) => ({ location, reason })))}` : ''
  return { decisions, question, instruction }
}

export function mergeDecisions(item: WorkItem, decisions: Comment[], deferred = false) {
  return item.comments.map(comment => {
    const decision = decisions.find(value => value.id === comment.id && value.body === comment.body)
    return decision ? { ...decision, deferred } : comment
  })
}

export async function applyDecisions(store: Store, item: WorkItem, decisions: Comment[], changed: boolean,
  client: Pick<PlatformClient, 'checkHead' | 'reply'> | undefined, assertCurrent: () => void, verifyOwner?: () => Promise<void>) {
  if (item.kind !== 'mine') throw new Error('只能处理自己 PR 的评论。')
  for (const comment of decisions) {
    if (comment.decision === 'fix') comment.applied = changed
    if (client && comment.decision === 'reply' && comment.reply?.trim()) {
      await assertHead(client, item)
      await verifyOwner?.()
      assertCurrent()
      await once(store, `reply:${item.id}:${comment.id}:${hash(comment.body)}`, marker => client.reply(item, comment, `[ReviewFlow] ${comment.reply}\n\n${marker}`))
      assertCurrent()
      comment.published = true
    }
  }
}
