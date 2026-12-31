import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, ArrowUp, Bell, Check, CheckCheck, ChevronDown, CircleAlert, CodeXml, Copy, FileCode2, FolderGit2, GitBranch, GitCommitHorizontal, History, Link2, LoaderCircle, LockKeyhole, MessageSquare, RefreshCw, Search, Sparkles, UserRoundCheck } from 'lucide-react'
import { activeReviewRule, buildStatus, canComment, canEdit, canReviewComment, commitUrl, compareFindings, findingResolutionLabel, isWork, label, modeName, openFindings, resolvedFindings, reviewRounds, type CommitEntry, type ConversationLink, type DiffPreview, type LocalConversation, type Message, type ReviewFlightEval, type ReviewHistoryEntry, type WorkItem } from '../../shared/model'
import { reviewers, reviewerName, reviewFocusLabel } from '../../shared/review'
import { timeAgo } from '../domain'
import { BuildState, Dialog, Empty, Select } from '../ui'
import { errorMessage, findProject, jobFor, linkedTree, request, sessionTarget, useLive, type ApprovalPreview, type Tab } from './client'
import { AccessNote, Choices, Initials, JobControls, OriginalLink, Pill, SourceIcon } from './Common'
import { ManualVote } from './Approval'
import { AuthorReview } from './ReviewAuthors'

function MessageTime({ message }: { message: Message }) {
  const { time } = useLive()
  return <time title={new Date(message.time).toLocaleString()}>{timeAgo(message.time, time)}{message.ref && <code>{message.ref.slice(0, 8)}</code>}</time>
}

function LinkConversation({ item, link, close }: { item: WorkItem; link?: ConversationLink; close: () => void }) {
  const { data, busy, post, time } = useLive()
  const coordinated = !!findProject(data, item)?.ownership
  const [manual, setManual] = useState('')
  const [lookup, setLookup] = useState('')
  const [matches, setMatches] = useState<LocalConversation[]>()
  const [choice, setChoice] = useState('')
  const [failure, setFailure] = useState('')
  const active = data.jobs.some(job => job.session === item.session && ['queued', 'running'].includes(job.state))
  const selected = matches?.find(candidate => candidate.thread === choice)
  useEffect(() => {
    let live = true
    setMatches(undefined); setChoice(''); setFailure('')
    const query = new URLSearchParams({ item: item.id })
    if (lookup) query.set('thread', lookup)
    request<LocalConversation[]>(`conversations?${query}`).then(found => {
      if (!live) return
      setMatches(found)
      if (found.length === 1 && !found[0].busy) setChoice(found[0].thread)
    }).catch(error => { if (live) setFailure(errorMessage(error)) })
    return () => { live = false }
  }, [item.id, item.head, lookup])
  async function bind(thread: string | null) {
    if (await post('conversations/link', { item: item.id, head: item.head, thread }, thread ? '已关联开发会话，后续验证优先复用原工作树' : '已解除关联，原会话与工作树保留')) close()
  }
  return <Dialog title={<><Link2 size={18} />关联本机 Codex 会话</>} close={close} className="conversation-dialog">
    <div className="form-body">
      <p>{findProject(data, item)?.slug} · {item.source} · {item.head.slice(0, 10)}</p>
      {link && <div className="linked-context"><strong>当前关联 · {link.name}</strong><FilePath path={link.cwd} /><small>{link.thread}</small></div>}
      {!matches && !failure && <p className="info-strip"><LoaderCircle size={15} className="spin" />正在查找本机开发会话…</p>}
      {failure && <p className="error" role="alert">{failure}</p>}
      {matches && (matches.length ? <label>匹配的会话<Select label="匹配的会话" value={choice} onChange={setChoice} options={[
        { value: '', label: '选择开发会话…' }, ...matches.map(entry => ({ value: entry.thread, disabled: entry.busy,
          label: `${entry.name} · ${timeAgo(entry.updated, time)}${entry.busy ? '（使用中）' : ''}` })),
      ]} /></label> : <p>{lookup ? '未找到该仓库可关联的本机会话。' : '未找到同仓库、同分支的会话。可以按会话 ID 查找。'}</p>)}
      {selected && <div className="linked-context"><FilePath path={selected.cwd} /><small>{selected.branch && `${selected.branch} · `}{selected.thread}</small></div>}
      <form className="find-thread" onSubmit={event => { event.preventDefault(); setLookup(manual.trim()) }}>
        <input aria-label="Codex 会话 ID" placeholder="或输入本机 Codex 会话 ID" value={manual} onChange={event => setManual(event.target.value)} />
        <button className="btn small" type="submit">{manual.trim() ? '查找' : '按分支匹配'}</button>
      </form>
      <p className="form-note"><LockKeyhole size={15} />关联后，验证评论和只读问答会续接原会话，内容会追加到该会话。请勿同时使用。仅当工作树干净且分支、提交都匹配时才复用；修复仍在独立工作树进行。</p>
      {coordinated && <p className="form-note">已开启跨机器协调。关联或更换会话后需用 CLI 认领；解除关联不会释放远端归属。原会话不可用时暂停处理。</p>}
      {active && <p role="status">此 PR 正在处理，结束后可更换关联。</p>}
    </div>
    <div className="form-actions">
      {link && <button className="quiet" disabled={busy || active} onClick={() => bind(null)}>解除关联</button>}
      <button className="btn" onClick={close}>取消</button>
      <button className="btn primary" disabled={busy || active || !selected || !coordinated && choice === link?.thread} onClick={() => bind(choice)}>确认关联</button>
    </div>
  </Dialog>
}

function ConversationButton({ item }: { item: WorkItem }) {
  const { data, post, notify, busy } = useLive()
  const [show, setShow] = useState(false)
  const link = data.conversations?.find(entry => entry.item === item.id)
  if (item.kind !== 'mine' || item.platform === 'local' || item.closed || item.fork || !findProject(data, item)?.enabled) return null
  async function checkOwner() {
    const result = await post<{ state: 'local' | 'other' | 'unclaimed'; claimedHere: boolean }>('pr-command',
      { action: 'ownership', request: { operation: 'status', item: item.id } })
    if (result) notify(result.state === 'unclaimed' ? '此 PR 尚未认领' : result.state === 'other' ? '其他机器持有此 PR'
      : result.claimedHere ? '本机已认领，作业执行前会复核会话' : '归属本机，仍需绑定并认领本机会话')
  }
  return <>
    {findProject(data, item)?.ownership && <button className="link" disabled={busy} onClick={checkOwner}>核对归属</button>}
    <button className="link conversation-link" title={link ? `${link.name} · ${link.cwd}` : '查找同仓库的原开发会话和工作树'} onClick={() => setShow(true)}><Link2 size={14} />{link ? '已关联开发会话' : '关联 Codex 会话'}</button>
    {show && createPortal(<LinkConversation item={item} link={link} close={() => setShow(false)} />, document.body)}
  </>
}

function Chat({ item }: { item: WorkItem }) {
  const { data, show, busy, tell } = useLive()
  const current = sessionTarget(data, item)
  const project = findProject(data, current)
  const tree = linkedTree(data, current)
  const original = data.conversations?.find(entry => entry.item === current.id)
  const [messages, setMessages] = useState<Message[]>([])
  const [failure, setFailure] = useState('')
  const [intent, setIntent] = useState('ask')
  const storageKey = `reviewflow.draft.${item.session}`
  const [text, setText] = useState(() => sessionStorage.getItem(storageKey) ?? '')
  const end = useRef<HTMLDivElement>(null)
  const last = data.messages.at(-1)?.id
  const canSuggest = current.kind === 'review' || canEdit(project?.mode) && !current.fork
  const canPost = current.kind === 'review' ? canReviewComment(project) : canComment(project?.mode)
  const needsAnswer = !!current.question && !!current.project
  const recipients = (needsAnswer || intent === 'suggest') && activeReviewRule(current, data.settings)?.passes
  useEffect(() => {
    let mounted = true
    request<Message[]>(`history?session=${encodeURIComponent(item.session)}`).then(entries => {
      if (mounted) { setMessages(entries); setFailure('') }
    }).catch(error => { if (mounted) setFailure(errorMessage(error)) })
    return () => { mounted = false }
  }, [item.session, last])
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }) }, [messages.length, current.question])

  async function submit() {
    if (busy || !text.trim()) return
    const mode = needsAnswer ? 'answer' : canSuggest && intent === 'suggest' ? 'suggest' : 'ask'
    if (await tell(current, text.trim(), mode)) { setText(''); sessionStorage.removeItem(storageKey) }
  }
  return <>
    <div className="session-context">
      <details><summary><FolderGit2 size={15} /><strong>{project?.slug || '待关联仓库'}</strong><span>{original ? '原开发会话' : tree ? tree.readOnly ? '只读快照' : '独立 WT' : ''}</span><ChevronDown size={14} /></summary>
        <div className="session-paths">
          {original && <><small>原开发会话 · {original.name} · {original.thread}</small><FilePath path={original.cwd} /></>}
          {project && !original && <><small>本地源码</small><FilePath path={tree?.source || project.path || '按需准备托管副本'} /></>}
          {tree && <><small>托管 Worktree · {tree.sha.slice(0, 10)}</small><FilePath path={tree.path} /></>}
          {jobFor(data, current)?.thread && <small>最近运行的 Codex 线程 · {jobFor(data, current)?.thread}</small>}
        </div>
      </details>
      <button className="quiet" onClick={() => show({ kind: 'history' })}><History size={15} />会话历史</button>
    </div>
    <div className="drawer-body chat-body">
      <div className="chat-hint"><LockKeyhole size={13} />{recipients ? `本次补充将交给 ${recipients.map(reviewerName).join('、')} 重新评审` : '对话只交给本地 Codex，不直接转发到 PR'}</div>
      {failure && <p className="error">{failure}</p>}
      {messages.map(message => message.role === 'event' ? <div className="chat-event" key={message.id}>{message.text}<MessageTime message={message} /></div>
        : <div className={`chat-message ${message.role === 'user' ? 'you' : 'codex'}`} key={message.id}>
          {message.role === 'user' ? <Initials name="我" /> : <img src="/reviewflow.svg" width={25} height={25} alt="Codex" />}
          <div><p>{message.text}</p><MessageTime message={message} /></div>
        </div>)}
      <JobControls item={current} />
      <PublishLocal item={current} />
      {current.question && <div className="question-in-chat"><strong><Sparkles size={15} />Codex 等你确认</strong><p>{current.question}</p><Choices item={current} inline /></div>}
      <div ref={end} />
    </div>
    {current.project && !current.closed && <form className="chat-compose live-compose" onSubmit={event => { event.preventDefault(); void submit() }}>
      {canSuggest && !needsAnswer && <div className="intent-switch">
        <button type="button" aria-pressed={intent === 'ask'} onClick={() => setIntent('ask')}>只询问</button>
        <button type="button" aria-pressed={intent === 'suggest'} onClick={() => setIntent('suggest')}>{current.kind === 'review' ? '补充评审要求' : '要求修改'}</button>
      </div>}
      <div><textarea rows={2} value={text} disabled={busy} aria-label="给 Codex 留言" placeholder={needsAnswer ? '输入你的回答，Codex 将继续处理…' : intent === 'suggest' ? '补充本轮要求…' : '询问进展、原因或实现细节…'}
        onChange={event => { setText(event.target.value); sessionStorage.setItem(storageKey, event.target.value) }} onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit() }
        }} /><button className="btn primary send" aria-label="发送给 Codex" disabled={busy || !text.trim()}><ArrowUp size={17} /></button></div>
      <span>{needsAnswer || intent === 'suggest' ? canPost ? '此仓库已授权发布评论' : '不向远端发布' : '只读询问'} · Enter 发送，Shift + Enter 换行</span>
    </form>}
  </>
}

export function FilePath({ path }: { path: string }) {
  const [copied, setCopied] = useState(false)
  return <div className="path"><code>{path}</code>
    <button className="icon-btn" type="button" title="复制路径" aria-label={`复制路径 ${path}`} onClick={async () => {
      try { await navigator.clipboard.writeText(path); setCopied(true); window.setTimeout(() => setCopied(false), 1800) } catch { setCopied(false) }
    }}>{copied ? <Check size={14} /> : <Copy size={14} />}</button>
  </div>
}

function PublishLocal({ item }: { item: WorkItem }) {
  const { data, post, busy } = useLive()
  const project = findProject(data, item)
  const tree = linkedTree(data, item)
  if (!tree || tree.readOnly || !tree.changed || tree.blocked || !tree.changeHash || item.closed || item.draft || item.fork || item.kind === 'review' || !project?.enabled || project.platform === 'local') return null
  if (project.mode !== 'publish' || project.test === 'none') {
    return <p className="subtle">改动保存在本地独立工作树；如需直接在此验证并推送，请将仓库设为「自动发布」并配置验证方式。</p>
  }
  const active = ['running', 'queued'].includes(item.state)
  async function publish() {
    if (!tree?.changeHash) return
    await post('publish-local', { item: item.id, head: item.head, changeHash: tree.changeHash, nonce: crypto.randomUUID() }, '已提交验证并推送任务')
  }
  return <div className="info-strip">
    <GitBranch size={15} />
    <span>本地工作树有已保存的修改（{tree.branch}）</span>
    <button className="btn primary small" disabled={busy || active} onClick={publish}>验证并提交推送</button>
  </div>
}

function Changes({ item }: { item: WorkItem }) {
  const { data, show } = useLive()
  const tree = linkedTree(data, item)
  const [diff, setDiff] = useState<DiffPreview>()
  const [failure, setFailure] = useState('')
  useEffect(() => {
    let alive = true
    if (!tree) return
    request<DiffPreview>(`changes?tree=${tree.id}`).then(result => {
      if (alive) { setDiff(result); setFailure('') }
    }).catch(error => { if (alive) setFailure(errorMessage(error)) })
    return () => { alive = false }
  }, [tree?.id, tree?.sha, tree?.changeHash, item.state])
  if (!tree) return <Empty title="当前没有活动工作树"><span>历史记录会保留，执行时按需创建工作树。</span></Empty>
  return <div className="live-report">
    <PublishLocal item={item} />
    <h3>源码仓库</h3><FilePath path={tree.source} />
    <h3>{tree.readOnly ? '只读快照' : '独立工作树'} · {tree.sha.slice(0, 10)}</h3><FilePath path={tree.path} />
    <p className="muted">{tree.readOnly ? '固定提交，只读模式' : `隔离检出 · 目标分支 ${tree.branch}`}</p>
    {tree.blocked && <p className="error">{tree.blocked}</p>}
    <button className="link" onClick={() => show({ kind: 'trees' })}>管理工作树<ArrowRight size={14} /></button>
    {item.checkResult && <div className="info-strip"><CheckCheck size={16} />{item.checkResult}</div>}
    {failure && <p className="error">{failure}</p>}
    {!failure && !diff && <p>正在读取变更…</p>}
    {diff && <><h3>{diff.kind === 'review' ? '本轮评审差异' : '未提交改动'} · {diff.files.length} 个文件</h3>
      {diff.patch ? <pre className="patch-code">{diff.patch.split('\n').map((line, index) => <span key={index} className={line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : ''}>{line}{'\n'}</span>)}</pre> : <p className="muted">工作树没有未提交的改动。</p>}
      {diff.truncated && <span className="subtle">仅显示前 150,000 个字符。</span>}
    </>}
  </div>
}

function formatDuration(ms: number) {
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function FlightEvalCard({ evaluation }: { evaluation?: ReviewFlightEval }) {
  if (!evaluation) return null
  const { baseline, ocr, overlap, effort } = evaluation
  const baselineHitRate = baseline.findings.length ? `${baseline.inlineMatches}/${baseline.findings.length}` : '—'
  const ocrHitRate = ocr.findings.length ? `${ocr.inlineMatches}/${ocr.findings.length}` : '—'
  return <section className="flight-eval" aria-label="Flight 对比评估">
    <div className="flight-eval-head">
      <strong><Sparkles size={15} />Flight A/B 对比评估（原生 vs OCR）</strong>
      <span className="round-tag">OCR effort: {effort}</span>
      <span className="round-tag">仅原生发帖 · OCR Shadow</span>
    </div>
    <div className="flight-overlap">
      <span className="delta-pill fixed">共识发现 {overlap.shared}</span>
      <span className="delta-pill open">仅原生发现 {overlap.baselineOnly}</span>
      <span className="delta-pill added">仅 OCR 发现 {overlap.ocrOnly}</span>
    </div>
    <table className="flight-table">
      <thead><tr><th>指标</th><th>原生通道 (Control)</th><th>OCR 通道 (Treatment)</th></tr></thead>
      <tbody>
        <tr><td>状态</td><td>{baseline.state === 'done' ? '完成' : baseline.state === 'waiting' ? '待确认' : '失败'}</td><td>{ocr.state === 'done' ? '完成' : ocr.state === 'waiting' ? '待确认' : '失败'}</td></tr>
        <tr><td>耗时</td><td>{formatDuration(baseline.durationMs)}</td><td>{formatDuration(ocr.durationMs)}</td></tr>
        <tr><td>发现数 (P1/P2/P3)</td><td>{baseline.findings.length} ({baseline.priorityCounts.P1}/{baseline.priorityCounts.P2}/{baseline.priorityCounts.P3})</td><td>{ocr.findings.length} ({ocr.priorityCounts.P1}/{ocr.priorityCounts.P2}/{ocr.priorityCounts.P3})</td></tr>
        <tr><td>行内精确命中</td><td>{baselineHitRate}</td><td>{ocrHitRate}</td></tr>
        {(ocr.totalTokens !== undefined || ocr.filesReviewed !== undefined) && (
          <tr><td>OCR 覆盖 / Token</td><td>—</td><td>{ocr.filesReviewed ?? '?'} 文件 · {ocr.totalTokens?.toLocaleString() ?? '—'} tokens</td></tr>
        )}
      </tbody>
    </table>
    {ocr.error && <p className="error" role="alert">OCR Shadow 失败（未阻塞主流程）：{ocr.error}</p>}
    {ocr.findings.length > 0 && <details className="round-findings">
      <summary><ChevronDown size={14} />查看 OCR Shadow 发现（{ocr.findings.length}）</summary>
      <div className="round-finding-items">
        {ocr.findings.map((finding, index) => <div className="round-finding-row" key={index}>
          <span className={`priority ${finding.priority.toLowerCase()}`}>{finding.priority}</span>
          <code>{finding.file}:{finding.line}</code>
          {finding.reviewers && <span className="round-tag">{finding.reviewers.join(', ')}</span>}
          <span>{finding.text}</span>
        </div>)}
      </div>
    </details>}
  </section>
}

function ReviewBreakdown({ item }: { item: WorkItem }) {
  const reports = item.reviewReports
  if (!reports?.length) return null
  const completed = reports.filter(report => report.state === 'done').length
  return <section className="review-breakdown" aria-label="模型评审结果">
    <h3><Sparkles size={16} />分项评审 <span>{completed}/{reports.length} 完成</span></h3>
    {reports.map(report => {
      const state = report.state === 'running' && item.state !== 'running' ? 'stopped' : report.state
      return <details key={report.reviewer} className={`model-result ${state}`} open={state === 'failed'}>
        <summary><ChevronDown size={14} /><span title={`${reviewers[report.reviewer].engine} · ${report.model}`}>{reviewerName(report)}</span>
          <span>{reviewFocusLabel(report.focus)}</span><strong>{state === 'running' ? '评审中' : state === 'stopped' ? '已停止' : state === 'failed' ? '失败' : state === 'waiting' ? '待回答' : report.count ? `${report.count} 条建议` : '无发现'}</strong>
        </summary>
        <small>{reviewers[report.reviewer].engine} · {report.model}</small>
        {report.summary && <p>{report.summary}</p>}
      </details>
    })}
  </section>
}

function CommitLink({ item, sha }: { item: WorkItem; sha: string }) {
  const url = commitUrl(item, sha)
  const short = sha.slice(0, 8)
  return url ? <a className="commit-sha" href={url} target="_blank" rel="noreferrer" title={sha}><code>{short}</code></a> : <code className="commit-sha" title={sha}>{short}</code>
}

function PrHistory({ item }: { item: WorkItem }) {
  const { data, time } = useLive()
  const project = findProject(data, item)
  const rangeKey = `${item.base}:${item.head}`
  const cached = item.commits && item.commitsHead === rangeKey ? item.commits : undefined
  const [commits, setCommits] = useState<CommitEntry[] | undefined>(cached ?? item.commits)
  const [source, setSource] = useState<'cache' | 'remote' | 'local' | undefined>(cached ? 'cache' : undefined)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState('')
  const rounds = reviewRounds(item, jobFor(data, item)?.finished)
  const doneBefore = (index: number): ReviewHistoryEntry | undefined => {
    for (let cursor = index - 1; cursor >= 0; cursor--) {
      if (rounds[cursor].state === 'done') return rounds[cursor]
    }
    return undefined
  }
  const roundsBySha = new Map<string, number[]>()
  for (const entry of rounds) {
    if (!entry.head) continue
    const key = entry.head.toLowerCase()
    roundsBySha.set(key, [...(roundsBySha.get(key) ?? []), entry.round])
  }

  async function load(refresh = false) {
    if (!project?.enabled || !item.head || !item.base) return
    setLoading(true)
    setFailure('')
    try {
      const result = await request<{ commits: CommitEntry[]; source: 'cache' | 'remote' | 'local' }>('pr-commits', { item: item.id, ...(refresh ? { refresh: true } : {}) })
      setCommits(result.commits)
      setSource(result.source)
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setCommits(cached ?? item.commits)
    setFailure('')
    if (cached) { setSource('cache'); return }
    if (!project?.enabled || item.closed || !item.head || !item.base) return
    let alive = true
    setLoading(true)
    request<{ commits: CommitEntry[]; source: 'cache' | 'remote' | 'local' }>('pr-commits', { item: item.id }).then(result => {
      if (alive) { setCommits(result.commits); setSource(result.source); setFailure('') }
    }).catch(error => {
      if (alive) setFailure(errorMessage(error))
    }).finally(() => {
      if (alive) setLoading(false)
    })
    return () => { alive = false }
  }, [item.id, item.head, item.base, item.commitsHead, item.closed, project?.enabled])

  return <div className="live-report pr-history">
    <section className="history-section" aria-label="Review 轮次历史">
      <div className="history-section-head">
        <h3><Sparkles size={16} />Review 轮次历史 <span>{rounds.length} 轮</span></h3>
      </div>
      {!rounds.length ? <p className="subtle">尚未完成任何评审轮次。</p> : <div className="round-list">
        {[...rounds].reverse().map((entry, reversedIndex) => {
          const index = rounds.length - 1 - reversedIndex
          const previous = entry.state === 'done' ? doneBefore(index) : undefined
          const delta = previous ? compareFindings(previous.findings, entry.findings) : undefined
          const roundOpen = openFindings(entry).length
          const roundResolved = resolvedFindings(entry).length
          return <article key={`${entry.round}-${entry.job || entry.finished}`} className={`round-card ${entry.state}`}>
            <div className="round-head">
              <strong className="round-badge">第 {entry.round} 轮</strong>
              <span className={`round-status ${entry.state === 'failed' ? 'failed' : roundOpen ? 'warn' : 'ok'}`}>
                {entry.state === 'failed' ? '评审失败' : !entry.findings.length ? '无发现' : !roundOpen ? `已解决 ${roundResolved} 条` : roundResolved ? `${roundOpen} 待解决 · ${roundResolved} 已解决` : `${entry.findings.length} 条建议`}
              </span>
              {entry.automatic !== undefined && <span className="round-tag">{entry.automatic ? '自动' : '手动'}</span>}
              {entry.engine && <span className="round-tag">{entry.engine === 'flight' ? 'Flight A/B' : entry.engine === 'ocr' ? 'OCR' : '原生'}</span>}
              {entry.state === 'done' && entry.findings.length > 0 && entry.published !== undefined && <span className="round-tag">{entry.published ? '已发布评论' : '仅本地'}</span>}
              <time title={new Date(entry.finished).toLocaleString()}>{timeAgo(entry.finished, time)}</time>
            </div>
            <div className="round-range">
              <GitCommitHorizontal size={14} />
              {entry.previousHead ? <><CommitLink item={item} sha={entry.previousHead} /><ArrowRight size={12} /><CommitLink item={item} sha={entry.head} /></>
                : <CommitLink item={item} sha={entry.head} />}
              {entry.note && <span className="subtle">· {entry.note}</span>}
            </div>
            {delta && <div className="round-delta">
              <span className="delta-pill fixed">已修复 {delta.fixed.length}</span>
              <span className="delta-pill open">仍存在 {delta.open.length}</span>
              <span className="delta-pill added">新增 {delta.added.length}</span>
            </div>}
            {!!entry.reports?.length && <div className="round-models">
              {entry.reports.map(report => <span key={report.reviewer} className={`round-model ${report.state}`} title={`${reviewers[report.reviewer].engine} · ${report.model}`}>
                {reviewerName(report)}：{report.state === 'failed' ? '失败' : report.count ? `${report.count} 条` : '无发现'}
              </span>)}
            </div>}
            {entry.flightEval && <FlightEvalCard evaluation={entry.flightEval} />}
            {entry.summary && <p className="round-summary">{entry.summary}</p>}
            {!!entry.findings.length && <details className="round-findings" open={reversedIndex === 0}>
              <summary><ChevronDown size={14} />本轮建议（{entry.findings.length}）</summary>
              <div className="round-finding-items">
                {entry.findings.map((finding, findingIndex) => <div className={`round-finding-row ${finding.resolved ? 'resolved' : ''}`} key={findingIndex}>
                  <span className={`priority ${finding.priority.toLowerCase()}`}>{finding.priority}</span>
                  <code>{finding.file}:{finding.line}</code>
                  {finding.resolved && <span className="finding-resolution">{findingResolutionLabel(finding.resolution)}</span>}
                  <span>{finding.text}</span>
                </div>)}
              </div>
            </details>}
            {!!delta?.fixed.length && <details className="round-findings fixed-findings">
              <summary><ChevronDown size={14} />较上一轮已修复（{delta.fixed.length}）</summary>
              <div className="round-finding-items">
                {delta.fixed.map((finding, findingIndex) => <div className="round-finding-row" key={findingIndex}>
                  <span className={`priority ${finding.priority.toLowerCase()}`}>{finding.priority}</span>
                  <code>{finding.file}:{finding.line}</code>
                  <span>{finding.text}</span>
                </div>)}
              </div>
            </details>}
          </article>
        })}
      </div>}
    </section>

    <section className="history-section" aria-label="Commit 历史">
      <div className="history-section-head">
        <h3><GitCommitHorizontal size={16} />Commit 历史 <span>{commits ? `${commits.length} 个提交` : loading ? '加载中…' : ''}</span></h3>
        {project?.enabled && !item.closed && <button className="link small-refresh" disabled={loading} onClick={() => void load(true)}>
          <RefreshCw size={13} className={loading ? 'spin' : ''} />刷新
        </button>}
      </div>
      {source === 'local' && item.platform === 'azure' && <p className="subtle">当前展示本地 Git 缓存提交（未包含 ADO 迭代编号）。</p>}
      {failure && <div role="alert" className="sync-error">{failure}</div>}
      {loading && !commits && <div role="status" className="info-strip"><LoaderCircle className="spin" size={15} />正在读取 Commit 历史…</div>}
      {commits && (!commits.length ? <p className="subtle">当前没有可展示的提交记录。</p> : <div className="commit-list">
        {[...commits].reverse().map(entry => {
          const matchedRounds = roundsBySha.get(entry.sha.toLowerCase())
          return <article className="commit-row" key={entry.sha}>
            <div className="commit-main">
              <div className="commit-top">
                {entry.iteration != null && <span className="iteration-badge">Iter #{entry.iteration}</span>}
                {entry.url ? <a className="commit-sha" href={entry.url} target="_blank" rel="noreferrer" title={entry.sha}><code>{entry.sha.slice(0, 8)}</code></a>
                  : <code className="commit-sha" title={entry.sha}>{entry.sha.slice(0, 8)}</code>}
                {matchedRounds?.map(round => <span key={round} className="commit-review-tag">第 {round} 轮评审</span>)}
                <time title={entry.date ? new Date(entry.date).toLocaleString() : ''}>{entry.date ? timeAgo(entry.date, time) : '—'}</time>
              </div>
              <p className="commit-title">{entry.title}</p>
              <small className="commit-author">{entry.author}</small>
            </div>
          </article>
        })}
      </div>)}
    </section>
  </div>
}

function Summary({ item }: { item: WorkItem }) {
  const { data, open } = useLive()
  const tree = linkedTree(data, item)
  const linked = data.items.find(entry => entry.id === item.linked)
  const rounds = reviewRounds(item, jobFor(data, item)?.finished)
  const lastDone = [...rounds].reverse().find(entry => entry.state === 'done')
  const prevDone = lastDone ? [...rounds].slice(0, rounds.indexOf(lastDone)).reverse().find(entry => entry.state === 'done') : undefined
  const delta = lastDone && prevDone ? compareFindings(prevDone.findings, lastDone.findings) : undefined
  return <div className="live-report">
    {item.kind === 'review' && <AuthorReview item={item} detail />}
    <JobControls item={item} />
    <PublishLocal item={item} />
    <ManualVote item={item} />
    {!isWork(item) && <div className="history-banner">
      <div className="history-banner-copy">
        <strong><History size={14} />{rounds.length ? `已评审 ${rounds.length} 轮` : 'Commit 与评审历史'}</strong>
        {delta && <span className="history-banner-delta">较上一轮：已修复 {delta.fixed.length} · 仍存在 {delta.open.length} · 新增 {delta.added.length}</span>}
        {!delta && item.commits?.length ? <span className="subtle">{item.commits.length} 个 Commit</span> : null}
      </div>
      <button className="link" onClick={() => open(item, 'history')}>查看历史<ArrowRight size={14} /></button>
    </div>}
    <div className="detail-binding">
      {linked && <button className="link" onClick={() => open(linked)}>{label(linked)}<ArrowRight size={14} /></button>}
      {tree && <button className="link" onClick={() => open(item, 'changes')}><GitBranch size={14} />{tree.readOnly ? '只读快照' : '独立工作树'} · {tree.sha.slice(0, 8)}<ArrowRight size={14} /></button>}
    </div>
    {item.question && <div className="question-in-chat"><strong><Sparkles size={15} />Codex 等你确认</strong><p>{item.question}</p><Choices item={item} /></div>}
    {item.area && <div className="subtle">Area Path：{item.area}</div>}
    {item.matchedBy && <div className="subtle">仓库来源：{item.matchedBy}</div>}
    {isWork(item) && item.description && <><h3>任务描述</h3><p>{item.description}</p></>}
    {!isWork(item) && item.description && <details className="fold"><summary><ChevronDown size={15} />PR 描述</summary><p>{item.description}</p></details>}
    {item.reviewReports ? <ReviewBreakdown item={item} /> : item.summary && <><h3><Sparkles size={16} />Codex 结论</h3><p>{item.summary}</p></>}
    {item.flightEval && <FlightEvalCard evaluation={item.flightEval} />}
    {!!item.findings?.length && (() => {
      const open = openFindings(item)
      const resolved = resolvedFindings(item)
      const ordered = [...open, ...resolved]
      return <>
        <h3>{resolved.length ? open.length ? `评审建议 · ${open.length} 待解决 · ${resolved.length} 已解决` : `评审建议 · 全部已解决 (${resolved.length})` : `评审建议 · ${item.findings.length}`}</h3>
        {ordered.map((finding, index) => <article className={`finding ${finding.resolved ? 'resolved' : ''}`} key={finding.marker || index}>
          <div className="file-line">
            <span className={`priority ${finding.priority.toLowerCase()}`}>{finding.priority}</span>
            <FileCode2 size={14} />{finding.file}:{finding.line}
            {finding.resolved && <span className="finding-resolution"><Check size={12} />{findingResolutionLabel(finding.resolution)}</span>}
            {finding.link && <a className="link finding-link" href={finding.link} target="_blank" rel="noreferrer">原评论 ↗</a>}
          </div>
          {finding.reviewers && <small className="finding-models">{item.reviewReports?.filter(report => finding.reviewers?.includes(report.reviewer)).map(reviewerName).join(' · ')}</small>}
          <p>{finding.text}</p>
        </article>)}
      </>
    })()}
    {item.checkResult && <div className="info-strip"><CheckCheck size={16} />{item.checkResult}</div>}
    {!['running', 'queued', 'failed', 'waiting'].includes(item.state) && item.note && <div className="subtle">{item.note}</div>}
  </div>
}

function Comments({ item }: { item: WorkItem }) {
  const { time, data, post, open, busy } = useLive()
  const canCheck = item.kind === 'mine' && !item.closed && findProject(data, item)?.enabled
  const blocked = !!item.question || ['running', 'queued'].includes(item.state)
  async function recheck(comment: string, updated: number) {
    if (blocked) { open(item, 'chat'); return }
    const input = { item: item.id, head: item.head, comment, updated, nonce: crypto.randomUUID() }
    if (await post('comments/recheck', input, '只读复核，不修改代码或回复平台')) open(item, 'chat')
  }
  if (!item.comments.length) return <Empty title="还没有评论" />
  return <div>{[...item.comments].sort((left, right) => right.updated - left.updated).map(comment => <article className="comment-card" key={comment.id}>
    <div className="thread-author"><Initials name={comment.author} /><strong>{comment.author}</strong><time>{timeAgo(comment.updated, time)}</time>
      {comment.link && <a className="link original-comment" href={comment.link} target="_blank" rel="noreferrer">原评论</a>}
    </div>
    <div className="file-line"><FileCode2 size={14} />{comment.location}{comment.resolved && ' · 已解决或过期'}</div><p>{comment.body}</p>
    {comment.decision && <div className="assessment"><strong><Sparkles size={14} />Codex · {comment.applied ? '已修改' : comment.published ? '已回复' : ({ fix: '建议采纳', reply: '不建议修改', ask: '需要确认', ignore: '无需处理' })[comment.decision]}</strong>
      <p>{comment.reason}</p>
      {!!comment.reply && comment.decision === 'reply' && <p>{comment.published ? '回复' : '建议回复'}：{comment.reply}</p>}
    </div>}
    {canCheck && comment.incoming && !comment.resolved && <button className="link recheck-comment" title={blocked ? '打开当前处理进度' : '在 Codex 对话中复核，不修改代码或发布回复'} disabled={busy} onClick={() => recheck(comment.id, comment.updated)}><Sparkles size={14} />{blocked ? '查看当前处理' : '只读复核'}</button>}
  </article>)}</div>
}

function Checks({ item }: { item: WorkItem }) {
  return <div className="live-report">
    {item.checkResult && <div className="info-strip"><CheckCheck size={16} />{item.checkResult}</div>}
    {item.conflict && <div className="sync-error"><CircleAlert size={15} />与目标分支冲突</div>}
    {item.checks.length ? <div className="check-list">{item.checks.map((check, index) => <div key={`${check.name}-${index}`}>
      <div className="check-row">{check.url ? <a className="link" href={check.url} target="_blank" rel="noreferrer">{check.name} ↗</a> : <span>{check.name}</span>}<BuildState build={check.status} /></div>
      {check.detail && <div className="subtle">{check.detail}</div>}
    </div>)}</div> : <Empty title="未收到构建状态" />}
  </div>
}

function Approvals({ item }: { item: WorkItem }) {
  if (!item.approvals.length && !item.requested.length) return <Empty title="尚未收到审批记录" />
  return <>{[...new Set([...item.approvals, ...item.requested])].map(name => <div className="approval-row" key={name}><Initials name={name} /><strong>{name}</strong>
    {item.approvals.includes(name) ? <span className="ok"><Check size={15} />已批准</span> : <span>未批准</span>}
  </div>)}</>
}

export function Details({ item, tab, approval }: { item: WorkItem; tab: Tab; approval?: ApprovalPreview }) {
  const { data, show, open } = useLive()
  const project = findProject(data, item)
  const [loadError, setLoadError] = useState('')
  useEffect(() => {
    if (!item.detailsDeferred || item.closed || !project?.enabled) return
    let live = true
    setLoadError('')
    request('review-details', { item: item.id }).catch(error => { if (live) setLoadError(errorMessage(error)) })
    return () => { live = false }
  }, [item.id, item.head, item.base, item.detailsDeferred, item.closed, project?.enabled])
  const hasTree = !!linkedTree(data, item)
  const remote = !isWork(item) && item.platform !== 'local'
  const rounds = reviewRounds(item, jobFor(data, item)?.finished).length
  const title = project?.slug || item.area || '等待关联'
  const panels = [
    { id: 'summary', name: isWork(item) ? '任务详情' : '概览', icon: CodeXml },
    ...(!isWork(item) ? [{ id: 'history', name: rounds ? `历史 · ${rounds}轮` : '历史', icon: GitCommitHorizontal }] : []),
    ...(remote ? [{ id: 'comments', name: `评论 ${item.detailsDeferred ? '…' : item.comments.length}`, icon: MessageSquare }, { id: 'checks', name: '检查', icon: buildStatus(item.checks) === 'failed' ? CircleAlert : CheckCheck }, { id: 'approval', name: `审批 ${item.approvals.length}`, icon: UserRoundCheck }] : []),
    ...(hasTree || tab === 'changes' ? [{ id: 'changes', name: '工作树', icon: GitBranch }] : []),
    { id: 'chat', name: 'Codex 对话', icon: Sparkles },
  ]
  return <Dialog drawer title={<><SourceIcon platform={item.platform} /><span>{label(item)}</span></>} actions={<OriginalLink item={item} full />} close={() => show(null)} className="details live-detail">
    <div className="detail-head"><div className="title-with-state"><h2>{item.title}</h2><Pill item={item} /></div>
      <div className="detail-meta"><strong title={title}>{title}</strong>{item.source && <span className="branch"><GitBranch size={14} />{item.source}<ArrowRight size={13} />{item.target}</span>}</div>
      <div className="identity-hint"><LockKeyhole size={13} />{item.kind === 'review' ? canReviewComment(project) ? '只读评审 · 发布建议' : '只读评审' : project ? modeName[project.mode] : '未分配工作树'}{item.head && ` · ${item.head.slice(0, 10)}`}{item.files != null && ` · ${item.files} 个文件`}<ConversationButton item={item} /></div>
    </div>
    <div className="detail-tabs" role="group" aria-label="工作项详情">{panels.map(({ id, name, icon: Icon }) => <button key={id} aria-pressed={tab === id} className={`${tab === id ? 'active' : ''} ${id === 'checks' && buildStatus(item.checks) === 'failed' ? 'failed' : ''}`} onClick={() => open(item, id as Tab)}><Icon size={14} />{name}</button>)}</div>
    <AccessNote item={item} />
    {item.detailsDeferred && tab !== 'changes' && tab !== 'history' ? <div className="drawer-body">
      {item.closed || !project?.enabled ? <Empty title="已关闭或暂停，详情未加载" /> : loadError
        ? <div role="alert" className="sync-error">{loadError}</div>
        : <div role="status" className="info-strip"><LoaderCircle className="spin" />正在加载 PR 详情、评论和检查…</div>}
    </div> : tab === 'chat' ? <Chat item={item} /> : <div key={tab} className="drawer-body">
      {tab === 'summary' && <Summary item={item} />}
      {tab === 'history' && <PrHistory item={item} />}
      {tab === 'comments' && <Comments item={item} />}
      {tab === 'checks' && <Checks item={item} />}
      {tab === 'approval' && <>
        {approval === 'checking' ? <div className="info-strip" role="status"><LoaderCircle className="spin" size={16} />正在核对账号和最新提交，尚未批准…</div>
          : <ManualVote item={item} approval={approval} />}
        <ReviewBreakdown item={item} /><Approvals item={item} />
      </>}
      {tab === 'changes' && <Changes item={item} />}
    </div>}
  </Dialog>
}

export function HistoryPanel({ activity }: { activity: boolean }) {
  const { data, show, open, time, go } = useLive()
  const [query, setQuery] = useState('')
  const [projectId, setProject] = useState('')
  const [matches, setMatches] = useState<string[]>([])
  const target = (session: string) => data.items.find(item => item.session === session && !isWork(item)) || data.items.find(item => item.session === session)
  useEffect(() => {
    if (!query.trim()) { setMatches([]); return }
    let alive = true
    const timer = window.setTimeout(() => request<string[]>(`search?q=${encodeURIComponent(query)}`).then(result => { if (alive) setMatches(result) }).catch(() => {}), 160)
    return () => { alive = false; clearTimeout(timer) }
  }, [query])
  const sessions = [...new Set(data.items.map(item => item.session))].flatMap(session => {
    const item = target(session)
    if (!item || projectId && item.project !== projectId) return []
    const recent = data.messages.findLast(message => message.session === session)
    const siblings = data.items.filter(row => row.session === session).map(entry => `${label(entry)} ${entry.title}`).join(' ')
    if (!matches.includes(session) && !`${siblings} ${findProject(data, item)?.slug || ''}`.toLowerCase().includes(query.toLowerCase())) return []
    return [{ item, recent, updated: recent?.time ?? item.updated }]
  }).sort((left, right) => right.updated - left.updated)
  return <Dialog drawer className="session-history" title={activity ? <><Bell size={18} />活动记录</> : <><History size={18} />Codex 会话历史</>} close={() => show(null)}>
    {activity ? <div className="drawer-body activity-list">
      {[...data.messages].reverse().map(message => {
        const item = target(message.session)
        return <button key={message.id} onClick={() => item ? open(item, 'chat') : go('repos')}><Sparkles size={16} />
          <span><strong>{item?.title || '仓库同步'}</strong><small>{message.text}</small></span><time>{timeAgo(message.time, time)}</time></button>
      })}
      {!data.messages.length && <Empty title="暂无活动" />}
    </div> : <>
      <div className="history-tools"><label className="search-box"><Search size={16} /><input aria-label="搜索会话" placeholder="搜索编号、标题或对话…" value={query} onChange={event => setQuery(event.target.value)} /></label>
        <Select label="项目" value={projectId} onChange={setProject} options={[{ value: '', label: '全部项目' }, ...data.projects.map(project => ({ value: project.id, label: project.slug }))]} />
      </div>
      <div className="drawer-body">
        {[...new Set(sessions.map(entry => entry.item.project))].map(id => {
          const entries = sessions.filter(entry => entry.item.project === id)
          const project = data.projects.find(project => project.id === id)
          return <section className="history-project" key={id}><h3><SourceIcon platform={project?.platform || 'local'} size={16} />{project?.slug || '待关联仓库'}<span>{entries.length}</span></h3>
            {entries.map(({ item, recent, updated }) => <button className="history-entry" key={item.session} onClick={() => open(item, 'chat')}><MessageSquare size={15} />
              <span><strong>{item.title}</strong><small>{label(item)} · {recent?.text || item.note}</small></span><time>{timeAgo(updated, time)}</time></button>)}
          </section>
        })}
        {!sessions.length && <Empty title="没有匹配的会话" />}
      </div><div className="history-footer">仅显示 ReviewFlow 管理的会话。回收工作树不会删除历史。</div>
    </>}
  </Dialog>
}
