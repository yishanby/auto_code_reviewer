import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, ArrowUpRight, Check, CircleAlert, UserRoundCheck } from 'lucide-react'
import { batchApprovalBlocker, buildStatus, canReviewComment, currentReview, needsApproval, openFindings, platformName, resolvedFindings, reviewRounds, type ApprovalPrompt, type WorkItem } from '../../shared/model'
import { ApprovalBadge } from '../ApprovalBadge'
import { BuildState, Dialog } from '../ui'
import { Pill } from './Common'
import { errorMessage, findProject, request, useLive } from './client'

const batchLimit = 10
interface VoteRow {
  item: WorkItem
  repository: string
  prompt?: ApprovalPrompt
  skipped?: string
  excluded?: boolean
  result?: string
  approved?: boolean
}

export function BatchApprove({ picked, clear }: { picked: WorkItem[]; clear: () => void }) {
  const { data, time, busy } = useLive()
  const [rows, setRows] = useState<VoteRow[]>([])
  const [phase, setPhase] = useState<'preparing' | 'ready' | 'submitting' | 'done'>('ready')
  const generation = useRef(0)
  useEffect(() => () => { generation.current++ }, [])
  const candidates = picked.filter(item => !batchApprovalBlocker(item, findProject(data, item), data.settings))
  const overflow = candidates.length > batchLimit
  const completed = rows.filter(row => row.approved).length

  function invalid(row: VoteRow) {
    if (row.skipped) return row.skipped
    if (!row.prompt) return '等待核对'
    if (row.prompt.expires <= time) return '确认已过期，请重新预览'
    const latest = data.items.find(item => item.id === row.item.id)
    if (!latest || latest.head !== row.prompt.head || latest.lastJob !== row.prompt.job || latest.target !== row.item.target) return '版本或评审轮次已变化'
    return batchApprovalBlocker(latest, findProject(data, latest), data.settings)
  }
  const ready = rows.filter(row => !row.excluded && !invalid(row))

  function update(id: string, change: Partial<VoteRow>) {
    setRows(previous => previous.map(row => row.item.id === id ? { ...row, ...change } : row))
  }

  async function prepare() {
    if (!candidates.length || overflow || rows.length) return
    const run = ++generation.current
    const snapshot = picked.map(item => {
      const project = findProject(data, item)
      return { item, repository: project?.slug || item.project, skipped: batchApprovalBlocker(item, project, data.settings) }
    })
    setRows(snapshot)
    setPhase('preparing')
    for (const { item, skipped } of snapshot) {
      if (run !== generation.current) return
      if (skipped) continue
      try {
        const prompt = await request<ApprovalPrompt>('approval/prepare', { item: item.id, head: item.head, batchJob: item.lastJob })
        if (run === generation.current) update(item.id, { prompt })
      } catch (error) {
        if (run === generation.current) update(item.id, { skipped: errorMessage(error) })
      }
    }
    if (run === generation.current) setPhase('ready')
  }

  async function confirm() {
    if (phase !== 'ready' || !ready.length) return
    const run = ++generation.current
    setRows(rows.map(row => ({ ...row, skipped: row.skipped || invalid(row) })))
    setPhase('submitting')
    for (const { item, prompt } of ready) {
      if (run !== generation.current) return
      if (!prompt || prompt.expires <= Date.now()) {
        update(item.id, { result: '已过期，未提交' })
        continue
      }
      update(item.id, { result: '正在核对并提交…' })
      try {
        const receipt = await request<{ ok: boolean }>('approval/confirm', { item: item.id, head: prompt.head, ticket: prompt.ticket })
        if (!receipt.ok) throw new Error('未收到确认，请到原平台核对。')
        update(item.id, { approved: true, result: '已批准' })
      } catch (error) {
        update(item.id, { result: `未确认：${errorMessage(error)}` })
      }
    }
    if (run === generation.current) setPhase('done')
  }

  function close() {
    if (phase === 'submitting') return
    generation.current++
    setRows([])
    if (phase === 'done') clear()
  }

  return <>
    {picked.length > 0 && <button className="btn small" disabled={busy || !candidates.length || overflow}
      title={overflow ? `一次最多批准 ${batchLimit} 个 PR` : '仅预览所选的无发现、待批准 PR；确认后才会投票'} onClick={prepare}>
      <UserRoundCheck size={15} />{overflow ? `最多选 ${batchLimit} 项批准` : `批量 Approve (${candidates.length})`}</button>}
    {rows.length > 0 && createPortal(<Dialog title="批量批准 PR" className="rule-dialog batch-vote" close={close}>
      <div className="form-body">
        <p role="status">{phase === 'preparing' ? '逐条核对账号和提交，尚未投票…'
          : phase === 'done' ? `已确认批准 ${completed} 项，其余 ${rows.length - completed} 项请查看下方结果。`
            : phase === 'submitting' ? `已确认 ${completed} 项，正在逐条处理，请勿关闭页面。`
              : `已选 ${rows.length} 项，将批准 ${ready.length} 项。仅投票，不合并。无发现不代表 CI 通过。`}</p>
        {rows.map(row => {
          const { item, prompt } = row
          const reason = invalid(row)
          const status = row.excluded ? '已取消选择' : !prompt && !row.skipped ? '等待核对' : reason ? `跳过：${reason}` : '待确认'
          return <section key={item.id} className="batch-vote-row">
            <label className="check-field">
              <input type="checkbox" checked={!!row.approved || !reason && !row.excluded && phase !== 'done'}
                disabled={phase !== 'ready' || !!reason} onChange={event => update(item.id, { excluded: !event.target.checked })} />
              <strong>{platformName[item.platform]} · {row.repository} #{item.number}</strong>
            </label>
            <div>{item.url ? <a href={item.url} target="_blank" rel="noreferrer">{item.title}</a> : item.title}</div>
            <p>{item.author} → {item.target} · <code title={item.head}>{item.head.slice(0, 12)}</code></p>
            {prompt && <p>批准账号：<strong>{prompt.actor}</strong> · {item.detailsDeferred ? '检查未加载' : <BuildState build={buildStatus(item.checks)} />}
              {item.conflict && ' · 有合并冲突'}{item.myApproval === 'changes' && ' · 曾要求修改'}</p>}
            <strong className={row.approved ? 'ok' : row.result || reason ? 'warn' : ''}>{row.result || status}</strong>
          </section>
        })}
        <p>每项确认有效期 60 秒。ADO 投票针对 PR，不锁定提交。已有自动完成策略的 PR 可能在获批后合并。未确认的投票请先到原平台核对，不会自动重试。</p>
      </div>
      <div className="form-actions">
        <button className="btn" disabled={phase === 'submitting'} onClick={close}>{phase === 'done' ? '关闭' : '取消'}</button>
        {phase === 'ready' && <button className="btn primary" disabled={!ready.length} onClick={confirm}>确认批准 {ready.length} 个 PR</button>}
      </div>
    </Dialog>, document.body)}
  </>
}

export function ApprovalShortcut({ item, hero }: { item: WorkItem; hero?: boolean }) {
  const { previewApproval, busy } = useLive()
  const prepare = () => previewApproval(item)
  return hero ? <button className="link" onClick={prepare} disabled={busy}>查看并批准<ArrowRight size={14} /></button>
    : <ApprovalBadge number={item.number} conflict={item.conflict} busy={busy} activate={prepare} />
}

export function ReviewStatus({ item }: { item: WorkItem }) {
  const rounds = reviewRounds(item).length
  if (needsApproval(item)) return <div className="review-signals"><ApprovalShortcut item={item} />{rounds > 0 && <span className="round-count-tag">第 {rounds} 轮</span>}</div>
  const approved = item.kind === 'review' && item.platform !== 'local' && !item.closed && !item.draft && item.myApproval === 'approved'
  const reports = item.reviewReports
  return <div className="review-signals"><Pill item={item} />
    {reports && item.state === 'running' ? <span className="approval-tag">已返回 {reports.filter(report => report.state !== 'running').length}/{reports.length}</span>
      : approved ? <span className="approval-tag ok"><Check size={12} />Approved{rounds > 0 ? ` · 第 ${rounds} 轮` : ''}</span>
      : rounds > 0 && <span className="round-count-tag">第 {rounds} 轮</span>}
  </div>
}

export function ManualVote({ item, approval }: { item: WorkItem; approval?: ApprovalPrompt }) {
  const { busy, data, post, time } = useLive()
  const [confirmation, setConfirmation] = useState(approval)
  const project = findProject(data, item)
  if (!project || item.platform === 'local' || item.kind !== 'review' || item.closed || item.draft) return null
  if (item.myApproval === 'approved') return <div className="human-vote approved"><Check size={16} />Approved · 当前账号已批准</div>
  if (!currentReview(item)) return <div className="info-strip"><UserRoundCheck size={16} />当前版本尚未完成评审，不能在此批准。</div>
  const sourceOnly = !canReviewComment(project) || !project.enabled
  const valid = confirmation && confirmation.item === item.id && confirmation.head === item.head && confirmation.job === item.lastJob && time < confirmation.expires
  const check = buildStatus(item.checks)
  async function prepare() {
    const response = await post<ApprovalPrompt>('approval/prepare', { item: item.id, head: item.head })
    if (response) setConfirmation(response)
  }
  async function confirm() {
    if (!confirmation || !valid) return
    const { ticket, head } = confirmation
    setConfirmation(undefined)
    await post('approval/confirm', { ticket, item: item.id, head }, '平台已确认你的批准')
  }
  return <div className="human-vote">
    <div className="vote-heading">
      <UserRoundCheck size={17} /><strong>{needsApproval(item) ? 'Need approval · 待我批准' : !item.myApproval || item.myApproval === 'unknown' ? '待核对个人审批状态' : '尚未批准'}</strong>
      {sourceOnly ? item.url && <a className="link" href={item.url} target="_blank" rel="noreferrer">去原平台批准<ArrowUpRight size={14} /></a>
        : !valid && <button type="button" className="btn small primary" onClick={prepare} disabled={busy}>Approve</button>}
    </div>
    {item.myApproval === 'previous' && <p>上一次批准针对的是旧提交。</p>}
    {sourceOnly ? <p>当前项目不允许远端写入。要在这里手动批准，请为仓库启用「仅发布评论」或「自动发布」。</p>
      : <p>{needsApproval(item) ? `${item.reviewReports?.length || 1} 个模型未发现问题。` : ''}只有你确认后才会批准，不会自动合并。</p>}
    {(() => {
      const open = openFindings(item).length
      const resolved = resolvedFindings(item).length
      const warnings = [open ? `${open} 条未解决评审建议` : '', check === 'failed' ? '检查失败' : check === 'running' ? '检查尚未结束' : '', item.conflict ? '存在合并冲突' : ''].filter(Boolean)
      return <>
        {warnings.length > 0 && <p className="vote-warning"><CircleAlert size={14} />{warnings.join(' · ')}</p>}
        {!open && resolved > 0 && <p className="subtle">{resolved} 条评审建议已在远端标记解决，请核对回复后再决定是否批准。</p>}
      </>
    })()}
    {!sourceOnly && confirmation && (valid ? <div className="confirm-vote">
      <p>确认以 <strong>{confirmation.actor}</strong> 的身份，在 {platformName[item.platform]} 批准 <strong>{project.slug} #{item.number}</strong> 的提交 <code>{confirmation.head.slice(0, 12)}</code>？</p>
      <div><button className="btn small" onClick={() => setConfirmation(undefined)}>取消</button><button className="btn small primary" onClick={confirm} disabled={busy}>确认 Approve</button></div>
    </div> : <p>版本或确认信息已过期，请重新核对。</p>)}
  </div>
}
