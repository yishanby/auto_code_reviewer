import {
  activityFor, beginTask, demoReviewRule, identityFor, isTask, mine, newReview, pending, replacePr, replaceTask,
  resolveThread, withChat, type WorkItem, type Workspace,
} from './domain'
import { currentItem, threadKey, workItems } from './local'

export interface Question {
  item: WorkItem
  title: string
  choices: string[]
  commentId?: string
}

export function questionFor(item: WorkItem): Question | undefined {
  if (isTask(item)) {
    if (item.phase === 'routing') return { item, title: '这个任务应该在哪个仓库实现？', choices: [] }
    if (item.phase !== 'question' || !item.question) return
    return {
      item, title: item.question,
      choices: item.choices ?? (item.number === 2408 ? ['导出所有筛选结果', '仅导出当前页'] : ['按工作区独立保存', '跨工作区共享']),
    }
  }
  if (!mine(item)) return
  const thread = pending(item).find(comment => comment.decision === 'confirm')
  if (!thread) return
  return { item, title: thread.text, choices: ['保留成功项，重试失败项', '整批回滚'], commentId: thread.id }
}

export function questions(state: Workspace) {
  return workItems(state).flatMap(item => {
    const question = questionFor(item)
    return question ? [question] : []
  }).sort((left, right) => right.item.updated - left.item.updated)
}

function summary(item: WorkItem) {
  if (isTask(item)) {
    if (item.phase === 'question') return `开工前还需确认：${item.question}`
    if (item.phase === 'implementing') return `正在处理 ${item.file}，完成后会按 ${item.criteria.length} 条验收条件检查并自动创建 PR。`
    return `任务尚未完成，计划修改 ${item.file}。`
  }
  if (item.author === 'guest') return '这是通过链接导入的演示 PR，尚未读取远端代码。'
  const build = item.build === 'failed' ? `构建失败：${item.failure?.split('\n')[0] ?? '检查未通过'}。` : item.conflict ? '当前分支和 main 有冲突。' : ''
  return `${build}本次变更涉及 ${item.files} 个文件，新增 ${item.added} 行、删除 ${item.removed} 行。${item.approved.length} 人已批准，${pending(item).length} 条评论未解决。`
}

export function sendToCodex(state: Workspace, context: WorkItem, input: string, now: number, answering = false): Workspace {
  const key = threadKey(context)
  const item = currentItem(state, key)
  const text = input.trim()
  if (!text || !item) return state
  const question = questionFor(item)
  if (answering && !question) return state
  const identity = identityFor(state.connections, item)
  let next = withChat(state, key, { author: 'you', text, time: now })
  const respond = (message: string) => withChat(next, key, { author: 'codex', text: message, time: now })
  if (isTask(item) && item.phase === 'routing') return respond('补充说明已保存。请在上面的列表中确认目标仓库，我不会猜测代码位置。')
  if (!answering && /进度|状态|阻塞|总结|情况|[?？]$/.test(text)) return respond(summary(item))
  if (!identity || ((isTask(item) || mine(item)) && identity.access !== 'write')) {
    return respond('说明已保存在本地。当前身份无法修改这个仓库，请先检查仓库凭据。')
  }
  if (isTask(item)) {
    if (answering || item.phase === 'ready' || item.phase === 'paused') {
      const task = beginTask(item, now, answering ? text : undefined)
      next = replaceTask(next, task, task.phase === 'question' ? '需要确认任务范围' : '已确认需求，继续实现', now)
      return respond(task.phase === 'question' ? task.question! : '已确认。我会继续实现并运行测试，通过后自动关联 PR。')
    }
    return respond('已记录这条说明，我会在本轮实现中一起考虑。')
  }
  if (!mine(item)) {
    const review = item.review?.phase === 'running' ? item.review : newReview('running', now, '收到补充说明，正在复核', demoReviewRule(item, state.rules)?.passes)
    next = replacePr(next, { ...item, review, updated: now }, activityFor(item, '已将补充说明加入评审', 'review', now))
    return respond('已纳入本轮评审。我会只读检查对应提交，不修改对方的分支。')
  }
  if (question && !answering) return respond('已保留你的补充说明。请回答上面的待确认问题，我会一起处理。')
  const threads = item.threads.map(thread => thread.id === question?.commentId
    ? resolveThread(thread, 'resolved', now) : thread)
  const pr = { ...item, threads, updated: now, editingUntil: now + 5500 }
  next = replacePr(next, pr, activityFor(pr, 'Codex 正在更新代码', 'review', now))
  return respond('已收到，我会更新代码、补充测试并重新检查构建。你的原话不会转发到 PR。')
}
