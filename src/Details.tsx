import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight, ArrowUp, Bot, Check, CheckCheck, ChevronRight, CircleAlert, CircleCheck, CodeXml,
  FileCode2, GitBranch, GitPullRequest, LoaderCircle, LockKeyhole, MessageSquare, Sparkles, UserRoundCheck,
} from 'lucide-react'
import { useApp } from './context'
import { DemoRuleAction } from './DemoReviewRules'
import { reviewFocusLabel, reviewerName } from '../shared/review'
import { questionFor } from './assistant'
import { currentItem, threadKey, treeFor } from './local'
import {
  accessLabel, durationText, elapsed, identityFor, implementationStage, isTask, itemLabel, needsVote, originOf, pending, sourceOf,
  people, progress, stage, timeAgo, type DetailTab, type PullRequest, type Task, type Thread, type WorkItem,
} from './domain'
import { AnswerChoices, Avatar, BuildState, Dialog, Empty, ExternalLink, ProviderIcon, StatusPill } from './ui'
import { SessionContext } from './Workspace'
import { assignmentLabels } from './routing'

function CodeDiff({ diff }: { diff: [string, string] }) {
  return <div className="diff"><code>− {diff[0]}</code><code>+ {diff[1]}</code></div>
}

const outcomes = { pending: '未解决', fixed: '已修复', replied: '已回复', resolved: '已解决' }
const decisions = { fix: '建议采纳', reply: '无需修改', confirm: '等待你确认' }

function CommentCard({ pr, thread }: { pr: PullRequest; thread: Thread }) {
  const { now, openItem } = useApp()
  const active = thread.outcome === 'pending'
  const author = thread.author === 'codex' ? 'Codex' : people[thread.author].name
  return <article className="comment-card">
    <div className="thread-author"><Avatar person={thread.author} size={27} /><strong>{author}</strong><time>{timeAgo(thread.time, now)}</time>
      <span className={`thread-state ${active ? 'open' : ''}`}>{!active && <Check size={13} />}{outcomes[thread.outcome]}</span>
    </div>
    <div className="file-line"><FileCode2 size={14} />{thread.file}</div>
    <p>{thread.text}</p>
    {thread.checked && thread.decision && <div className="assessment">
      <strong><Sparkles size={14} />Codex · {active ? decisions[thread.decision] : outcomes[thread.outcome]}</strong>
      <p>{thread.reason}</p>
      {active && thread.decision === 'confirm' && <button className="link" onClick={() => openItem(pr, 'review')}>回答 Codex<ArrowRight size={14} /></button>}
    </div>}
    {thread.diff && thread.checked && <details className="diff-fold">
      <summary><ChevronRight size={14} />{thread.outcome === 'fixed' ? '查看修复' : '预览建议'}</summary><CodeDiff diff={thread.diff} />
    </details>}
    {active && thread.checked && thread.decision === 'reply' && thread.suggestedReply && <details className="diff-fold">
      <summary><ChevronRight size={14} />查看回复草稿</summary><p>{thread.suggestedReply}</p>
    </details>}
    {thread.replies?.map((reply, index) => <div className="reply" key={`${reply.time}-${index}`}>
      <strong>{reply.auto ? 'Codex 自动回复' : '我的回复'}</strong><time>{timeAgo(reply.time, now)}</time><p>{reply.text}</p>
    </div>)}
  </article>
}

function Comments({ pr }: { pr: PullRequest }) {
  const open = pending(pr)
  const other = pr.threads.filter(thread => thread.outcome !== 'pending')
  const render = (thread: Thread) => <CommentCard key={thread.id} pr={pr} thread={thread} />
  if (!pr.threads.length) return <Empty title="还没有评论"><span>新的评审评论会出现在这里。</span></Empty>
  return <div className="comments">
    <div className="summary-line">
      <strong>{open.length ? `${open.length} 条未解决 · ${other.length} 条已处理` : '所有评论均已处理'}</strong>
      {(pr.validatingUntil || pr.editingUntil) && <span className="run-data"><LoaderCircle className="spin" size={15} />Codex 处理中</span>}
    </div>
    {open.map(render)}
    {open.length > 0 && other.length > 0 ? <details className="resolved-fold">
      <summary><ChevronRight size={15} />查看已处理的 {other.length} 条评论</summary>{other.map(render)}
    </details> : other.map(render)}
  </div>
}

function Checks({ pr }: { pr: PullRequest }) {
  const { openItem } = useApp()
  const failed = pr.build === 'failed'
  const running = pr.build === 'running'
  const none = pr.build === 'none'
  const stop = failed && pr.failureAt === 'build' ? 1 : 2
  const states = ['代码规范 / Lint', '编译构建 / Build', '单元测试 / Test'].map((name, index) => {
    if (none || index > stop || (running && index === 2)) return { name, state: 'none' as const }
    if (failed && index === stop) return { name, state: 'failed' as const }
    if (running && index === 1) return { name, state: 'running' as const }
    return { name, state: 'passed' as const }
  })
  return <div className="checks">
    <div className="summary-line"><strong>{failed ? '1 项检查失败' : none ? '暂未运行检查' : running ? '正在运行检查' : '全部检查已通过'}</strong>
      {failed && <button className="link" onClick={() => openItem(pr, 'review')}><Sparkles size={15} />{questionFor(pr) ? '回答 Codex' : '给 Codex 留言'}</button>}
    </div>
    <div className="check-list">
      {states.map(({ name, state }) => <div key={name}>
        <div className="check-row"><span>{name}</span><BuildState build={state} /></div>
        {state === 'failed' && <pre>{pr.failure || '检查未通过'}</pre>}
      </div>)}
    </div>
    {failed && pr.threads.length > 0 && <button className="link check-comments" onClick={() => openItem(pr, 'comments')}><MessageSquare size={15} />查看 {pr.threads.length} 条评论<ArrowRight size={14} /></button>}
    <div className="summary-line"><strong>合并状态</strong></div>
    <div className="info-strip"><GitBranch size={16} />{pr.conflict ? '与 main 存在合并冲突，Codex 将在独立工作树中处理。' : pr.draft ? '当前 PR 为草稿。' : '与 main 无合并冲突。'}</div>
  </div>
}

function DemoVote({ pr, preview = false }: { pr: PullRequest; preview?: boolean }) {
  const { setState } = useApp()
  const [confirming, setConfirming] = useState(preview)
  if (pr.approved.includes('you')) return <div className="human-vote approved"><Check size={15} />Approved · 演示账号已批准</div>
  if (!needsVote(pr)) return null
  const vote = () => {
    const time = Date.now()
    setState(state => ({ ...state, prs: state.prs.map(item => item.id === pr.id && needsVote(item) && item.revision === pr.revision
      ? { ...item, approved: [...item.approved, 'you'], requested: item.requested.filter(person => person !== 'you'), updated: time } : item) }))
  }
  return <div className="human-vote demo-vote"><div className="vote-heading"><strong>Need approval · 待我批准</strong>
    {!confirming && <button className="btn small primary" onClick={() => setConfirming(true)}>Approve</button>}
  </div>
    {confirming ? <div className="confirm-vote"><p>模拟批准 {pr.repo} #{pr.number}？只更新演示数据。</p>
      <div><button className="btn small" onClick={() => setConfirming(false)}>取消</button><button className="btn small primary" onClick={vote}>模拟确认 Approve</button></div>
    </div> : <p>Codex 不会自动批准 PR。此处仅作演示。</p>}
  </div>
}

function Approvals({ pr }: { pr: PullRequest }) {
  if (!pr.approved.length && !pr.requested.length) return <Empty title="尚未指定审批人" />
  return <div className="approvals">
    <div className="summary-line"><strong>{pr.approved.length} 人已批准 · {pr.requested.length} 人待评审</strong></div>
    {[...pr.approved, ...pr.requested].map(person => <div className="approval-row" key={person}>
      <Avatar person={person} size={33} /><strong>{people[person].name}{person === 'you' && '（我）'}</strong>
      {pr.approved.includes(person) ? <span className="ok"><CircleCheck size={16} />已批准</span> : <span>待评审</span>}
    </div>)}
  </div>
}

function RunSummary({ item }: { item: WorkItem }) {
  const { now, openItem } = useApp()
  const task = isTask(item)
  const run = task ? item.work : item.review
  if (!run) {
    if (!task && (item.validatingUntil || item.editingUntil)) return <div className="info-strip"><LoaderCircle size={16} className="spin" />Codex 正在{item.validatingUntil ? '验证评论' : '更新代码'}…</div>
    return null
  }
  const percent = progress(run, now)
  const active = run.phase === 'running'
  const paused = run.phase === 'paused'
  const finished = run.phase === 'complete'
  const title = task ? '任务实现' : '代码评审'
  return <div className="run-summary">
    <div className="summary-line"><strong><Sparkles size={16} />{title}{finished ? '完成' : paused ? '已暂停' : active ? '中' : run.phase === 'skipped' ? '已跳过' : '待开始'}</strong>
      {finished && !task && item.threads.length > 0 && <button className="link" onClick={() => openItem(item, 'comments')}>查看评论<ArrowRight size={14} /></button>}
    </div>
    {(active || paused) && <><div className="progress-track"><span style={{ width: `${percent}%` }} /></div>
      <div className="run-data"><span>{task ? implementationStage(percent) : stage(percent)} · {percent}%</span><span>{durationText(elapsed(run, now))}</span></div></>}
    <p>{finished ? run.result ?? '代码改动和相关测试已完成。' : run.reason}</p>
    {run.passes?.map(pass => <p key={pass.reviewer}>{reviewerName(pass)} · {reviewFocusLabel(pass.focus)} · 仅演示</p>)}
  </div>
}

function CodexChat({ item }: { item: WorkItem }) {
  const { state, setState, now, tellCodex, openItem } = useApp()
  const key = threadKey(item)
  const target = currentItem(state, key) ?? item
  const text = state.local.drafts[key] ?? ''
  const history = state.chats[key] ?? []
  const question = questionFor(target)
  const last = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (history.length) last.current?.scrollIntoView({ block: 'nearest' })
  }, [history.length])
  useEffect(() => {
    if (question && window.innerWidth > 700) composer.current?.focus({ preventScroll: true })
  }, [key, !!question])
  function draft(value: string) {
    setState(previous => ({ ...previous, local: { ...previous.local, drafts: { ...previous.local.drafts, [key]: value } } }))
  }
  function send() {
    if (!text.trim()) return
    tellCodex(target, text, !!question && !/[?？]$/.test(text.trim()))
    draft('')
  }
  return <>
    {item.repo && <SessionContext item={item} />}
    <div className="drawer-body chat-body">
      <RunSummary item={target} />
      {!isTask(target) && <DemoVote pr={target} />}
      <div className="chat-hint"><LockKeyhole size={13} />对话仅保存在本地，不会转发你的原话</div>
      {history.map((message, index) => {
        const timestamp = <time title={new Date(message.time).toLocaleString('zh-CN')}>{timeAgo(message.time, now)}{message.revision && <code>{message.revision}</code>}</time>
        const id = `${message.time}-${index}`
        if (question && message.text === question.title) return null
        if (message.author === 'event') return <div className="chat-event" key={id}>{message.text}{timestamp}</div>
        return <div key={id} className={`chat-message ${message.author}`}>
          <Avatar person={message.author} size={26} /><div><p>{message.text}</p>{timestamp}</div>
        </div>
      })}
      {question && <div className="question-in-chat">
        <strong><Sparkles size={15} />Codex 等你确认</strong><p>{question.title}</p>
        <AnswerChoices question={question}><button className="link" onClick={() => openItem(target, isTask(target) ? 'task' : 'comments')}>{isTask(target) ? '任务详情' : '查看原评论'}</button></AnswerChoices>
      </div>}
      {!history.length && !question && <div className="chat-intro"><Bot size={25} /><strong>给 Codex 留言</strong>
        <p>补充要求或询问进度，后续步骤会自动执行。</p>
        <button className="btn small" onClick={() => tellCodex(target, '总结一下当前进度，有什么阻塞？')}>总结当前进度</button>
      </div>}
      <div ref={last} />
    </div>
    <form className="chat-compose" onSubmit={event => { event.preventDefault(); send() }}>
      <div><textarea ref={composer} rows={2} value={text} onChange={event => draft(event.target.value)} aria-label="与 Codex 沟通" placeholder={question ? '输入你的回答，Codex 会自动继续…' : '给 Codex 补充说明，或询问进度…'} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() }
      }} /><button className="btn primary send" aria-label="发送给 Codex" disabled={!text.trim()}><ArrowUp size={17} /></button></div>
      <span>本地演示 · 回复由示例逻辑生成</span>
    </form>
  </>
}

function TaskDetail({ task }: { task: Task }) {
  const { state, openItem, show } = useApp()
  const linked = state.prs.find(pr => pr.id === task.prId)
  const tree = treeFor(state, task)
  const question = questionFor(task)
  const done = task.phase === 'verified' || task.phase === 'linked'
  return <div className="task-detail">
    <div className="task-binding">
      {linked ? <button className="link" onClick={() => openItem(linked)}><GitPullRequest size={15} />关联 PR #{linked.number}<ArrowRight size={14} /></button>
        : <span>{task.assignedBy ? `仓库来源：${assignmentLabels[task.assignedBy]}` : `区域：${sourceOf(task)}`}</span>}
      {tree && <button className="link" title={tree.path} onClick={() => show({ kind: 'trees', repo: task, focus: tree.key })}><GitBranch size={14} />WT · {tree.ref}<ChevronRight size={14} /></button>}
    </div>
    <h3>任务描述</h3><p>{task.summary}</p>
    <h3>验收条件</h3>
    {task.criteria.map(criterion => <p key={criterion} className={`criterion ${done ? 'met' : ''}`}><CircleCheck size={15} />{criterion}</p>)}
    {question && <div className="task-question">
      <strong><Sparkles size={15} />Codex 等你确认</strong><p>{question.title}</p>
      <AnswerChoices question={question}><button className="link" onClick={() => openItem(task, 'review')}>自定义回答<ArrowRight size={15} /></button></AnswerChoices>
    </div>}
    {task.answer && <div className="info-strip"><Check size={16} />已确认：{task.answer}</div>}
    {(task.phase === 'implementing' || task.phase === 'paused') && <RunSummary item={task} />}
    {done && <><h3>实现结果</h3><div className="check-row"><div className="file-line"><FileCode2 size={14} />{task.file}</div><BuildState build="passed" label="测试通过" /></div>
      <CodeDiff diff={task.diff} />
    </>}
  </div>
}

export function Details({ item, tab }: { item: WorkItem; tab: DetailTab }) {
  const { show, state, openItem, go } = useApp()
  const task = isTask(item)
  const identity = identityFor(state.connections, item)
  const source = !task && item.taskId ? state.tasks.find(entry => entry.id === item.taskId) : undefined
  const panels = task ? [{ id: 'task', label: '任务详情', icon: CodeXml }] : [
    { id: 'comments', label: `评论 ${item.threads.length}`, icon: MessageSquare },
    { id: 'checks', label: '构建与检查', icon: item.build === 'failed' ? CircleAlert : CheckCheck },
    { id: 'approvals', label: `审批 ${item.approved.length}`, icon: UserRoundCheck },
  ]
  return <Dialog drawer title={<><ProviderIcon provider={originOf(item)} size={19} />{task ? itemLabel(item) : item.repo} #{item.number}</>} actions={<ExternalLink pr={item} text />} className="details" close={() => show(null)}>
    <div className="detail-head">
      <div className="title-with-state"><h2>{item.title}</h2><StatusPill pr={item} /></div>
      <div className="detail-meta">
        {task ? item.repo ? <><ProviderIcon provider={item.provider} size={15} />{item.namespace}/{item.repo}</> : <span>尚未指定目标仓库，未创建工作树</span> : <><Avatar person={item.author} size={20} />{people[item.author].name}</>}
        {item.repo && <><span className="divider" /><span className="branch"><GitBranch size={14} />{item.branch}<ArrowRight size={13} />main</span></>}
        {source && <button className="link" onClick={() => openItem(source)}>{itemLabel(source)} #{source.number}</button>}
      </div>
      {item.repo && <div className="identity-hint"><LockKeyhole size={12} />{identity ? `${identity.label} · ${accessLabel[identity.access]}` : '未配置访问凭据'}<span>仅演示</span></div>}
      {!task && item.author !== 'you' && <DemoRuleAction pr={item} />}
    </div>
    <div className="detail-tabs" role="group" aria-label="详情分类">
      {[...panels, { id: 'review', label: 'Codex 对话', icon: Sparkles }].map(({ id, label, icon: Icon }) => <button key={id} className={`${id === tab ? 'active' : ''} ${id === 'checks' && !task && item.build === 'failed' ? 'failed' : ''}`} aria-pressed={tab === id} onClick={() => openItem(item, id as DetailTab)}><Icon size={15} />{label}</button>)}
    </div>
    {item.repo && identity?.access !== 'write' && <div className="access-info"><CircleAlert size={15} />
      <span>{!identity ? '未连接仓库，仅展示本地快照。' : identity.access === 'read' ? '只读身份：可查看建议，不能修复、回复或推送。' : '当前身份可评论，不能修改代码或推送。'}</span>
      <button className="link" onClick={() => go('repos')}>管理凭据</button>
    </div>}
    {tab === 'review' ? <CodexChat item={item} /> : <div className="drawer-body" key={tab}>
      {task && <TaskDetail task={item} />}
      {!task && tab === 'comments' && <Comments pr={item} />}
      {!task && tab === 'checks' && <Checks pr={item} />}
      {!task && tab === 'approvals' && <><DemoVote key={item.revision} pr={item} preview /><Approvals pr={item} /></>}
    </div>}
  </Dialog>
}
