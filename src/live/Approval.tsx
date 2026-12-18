import { useState } from 'react'
import { ArrowRight, ArrowUpRight, Check, CircleAlert, UserRoundCheck } from 'lucide-react'
import { buildStatus, canComment, currentReview, needsApproval, platformName, type ApprovalPrompt, type WorkItem } from '../../shared/model'
import { ApprovalBadge } from '../ApprovalBadge'
import { Pill } from './Common'
import { findProject, useLive } from './client'

export function ApprovalShortcut({ item, hero }: { item: WorkItem; hero?: boolean }) {
  const { previewApproval, busy } = useLive()
  const prepare = () => previewApproval(item)
  return hero ? <button className="link" onClick={prepare} disabled={busy}>查看并批准<ArrowRight size={14} /></button>
    : <ApprovalBadge number={item.number} conflict={item.conflict} busy={busy} activate={prepare} />
}

export function ReviewStatus({ item }: { item: WorkItem }) {
  if (needsApproval(item)) return <ApprovalShortcut item={item} />
  const approved = item.kind === 'review' && item.platform !== 'local' && !item.closed && !item.draft && item.myApproval === 'approved'
  const reports = item.reviewReports
  return <div className="review-signals"><Pill item={item} />
    {reports && item.state === 'running' ? <span className="approval-tag">已返回 {reports.filter(report => report.state !== 'running').length}/{reports.length}</span>
      : approved && <span className="approval-tag ok"><Check size={12} />Approved</span>}
  </div>
}

export function ManualVote({ item, approval }: { item: WorkItem; approval?: ApprovalPrompt }) {
  const { busy, data, post, time } = useLive()
  const [confirmation, setConfirmation] = useState(approval)
  const project = findProject(data, item)
  if (!project || item.platform === 'local' || item.kind !== 'review' || item.closed || item.draft) return null
  if (item.myApproval === 'approved') return <div className="human-vote approved"><Check size={16} />Approved · 当前账号已批准</div>
  if (!currentReview(item)) return <div className="info-strip"><UserRoundCheck size={16} />当前版本尚未完成评审，不能在此批准。</div>
  const sourceOnly = !canComment(project.mode) || !project.enabled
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
    {(item.findings?.length || check === 'failed' || check === 'running' || item.conflict) ? <p className="vote-warning"><CircleAlert size={14} />{[item.findings?.length ? `${item.findings.length} 条评审建议` : '', check === 'failed' ? '检查失败' : check === 'running' ? '检查尚未结束' : '', item.conflict ? '存在合并冲突' : ''].filter(Boolean).join(' · ')}</p> : null}
    {!sourceOnly && confirmation && (valid ? <div className="confirm-vote">
      <p>确认以 <strong>{confirmation.actor}</strong> 的身份，在 {platformName[item.platform]} 批准 <strong>{project.slug} #{item.number}</strong> 的提交 <code>{confirmation.head.slice(0, 12)}</code>？</p>
      <div><button className="btn small" onClick={() => setConfirmation(undefined)}>取消</button><button className="btn small primary" onClick={confirm} disabled={busy}>确认 Approve</button></div>
    </div> : <p>版本或确认信息已过期，请重新核对。</p>)}
  </div>
}
