import { ChevronRight, Sparkles, UserRoundCheck } from 'lucide-react'

export function ApprovalBadge({ number, activate, busy, conflict }: {
  number: number; activate: () => void; busy?: boolean; conflict?: boolean
}) {
  return <button type="button" className={`approval-badge${conflict ? ' conflict' : ''}`} disabled={busy}
    title="No findings · Need approval，点击核对后手动批准" aria-label={`PR #${number} · No findings · 待我批准${conflict ? '，存在合并冲突' : ''}`}
    onClick={event => { event.stopPropagation(); activate() }}>
    <span><Sparkles size={13} />No findings</span>
    <strong>{conflict ? '有冲突 · 待批' : '待我批准'}<ChevronRight size={13} /></strong>
  </button>
}

export function ApprovalFilter({ count, selected, change }: { count: number; selected: boolean; change: () => void }) {
  if (!count && !selected) return null
  return <button type="button" className="approval-filter" aria-pressed={selected} title={selected ? '取消待批准筛选' : '仅看待我批准的 PR'} onClick={change}>
    <UserRoundCheck size={15} />待我批准 <strong>{count}</strong>
  </button>
}
