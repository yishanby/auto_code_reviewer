import { useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, CodeXml, LockKeyhole, Plus, Trash2, UserRound } from 'lucide-react'
import { reviewBatchLimit, type ReviewRule, type ReviewRuleAction } from '../shared/model'
import type { Provider } from './domain'
import { Dialog, ProviderIcon, Select, Toggle } from './ui'

export function ReviewSelection<Item>({ eligible, picked, repeat, choose, review, busy, children }: {
  eligible: Item[]; picked: Item[]; repeat: number; choose: (items: Item[]) => void; review: () => void; busy?: boolean; children?: ReactNode
}) {
  const all = picked.length > 0 && picked.length === Math.min(eligible.length, reviewBatchLimit)
  return <div className="review-toolbar">
    <div className="batch-actions">
      <label><input type="checkbox" aria-label="全选当前可评审项" checked={all} disabled={!eligible.length || busy}
        ref={input => { if (input) input.indeterminate = !!picked.length && !all }} onChange={() => choose(all ? [] : eligible.slice(0, reviewBatchLimit))} />
        {eligible.length > reviewBatchLimit ? `前 ${reviewBatchLimit} 项` : '全选'}</label>
      <button className={`btn small ${picked.length ? 'primary' : ''}`} title={picked.length ? '只评审当前选中的版本' : '请先勾选要评审的项目'} disabled={!picked.length || busy} onClick={review}><CodeXml size={15} />Review{picked.length ? ` (${picked.length})` : ''}</button>
    </div>
    {picked.length ? <div className="batch-info"><span>{repeat > 0 && `含 ${repeat} 项重新评审 · `}仅本次，不添加规则</span><button className="link" onClick={() => choose([])}>清空</button></div> : children}
  </div>
}

export interface RuleSource {
  id: string
  name: string
  provider: Provider
  enabled: boolean
  canComment: boolean
  authors: { value: string; label: string }[]
}

interface RuleProps {
  sources: RuleSource[]
  rules: ReviewRule[]
  busy?: boolean
  change: (project: string, author: string, action: ReviewRuleAction) => boolean | Promise<boolean>
  connect: () => void
}

interface AddProps extends RuleProps {
  target?: { project: string; author: string; number: number }
  compact?: boolean
}

function RuleDialog({ sources, rules, busy, change, connect, close, target }: AddProps & { close: () => void }) {
  const available = sources.filter(source => source.enabled)
  const [project, setProject] = useState(target?.project ?? (available.length === 1 ? available[0].id : ''))
  const [author, setAuthor] = useState(target?.author ?? '')
  const [attempted, setAttempted] = useState(false)
  const repo = available.find(source => source.id === project)
  const existing = rules.filter(rule => rule.project === project)
  const options = (repo?.authors || []).map(option => {
    const rule = existing.find(entry => entry.author === option.value)
    return { ...option, disabled: rule?.enabled, label: option.label + (rule ? rule.enabled ? '（已开启）' : '（已关闭）' : '') }
  })
  const issue = !repo ? '请先选择仓库。' : !options.length ? '该仓库还没有同步到他人的 PR，请同步后再添加。'
    : options.every(option => option.disabled) ? '该仓库已为所有可选作者开启自动评审。'
      : !options.some(option => option.value === author && !option.disabled) ? '请选择尚未开启自动评审的作者。' : ''
  return <Dialog title={<><CodeXml size={18} />添加自动评审</>} close={close}>
    <div className="form-body">
      {!available.length ? <p>请先连接并启用 GitHub 或 Azure DevOps 仓库。</p> : <>
        {target && repo ? <div className="rule-target">
          <span>仓库（Repo）</span><strong><ProviderIcon provider={repo.provider} size={17} />{repo.name}</strong>
          <span>PR #{target.number} 作者</span><strong><UserRound size={16} />{repo.authors.find(option => option.value === author)?.label}</strong>
        </div> : <>
          <label>仓库（Repo）<Select label="自动评审仓库" value={project} onChange={value => { setProject(value); setAuthor(''); setAttempted(false) }}
            options={[{ value: '', label: '选择仓库…' }, ...available.map(source => ({ value: source.id, label: `${source.name} · ${source.provider}` }))]} /></label>
          <label>PR 作者<Select label="PR 作者" disabled={!options.length} value={author} onChange={setAuthor}
            options={[{ value: '', label: !repo ? '请先选择仓库' : options.length ? '选择作者…' : '尚未同步到他人的 PR' }, ...options]} /></label>
        </>}
        {issue && (attempted || repo && options.every(option => option.disabled)) && <p className="error" role="alert">{issue}</p>}
        <p className="form-note"><LockKeyhole size={15} />只评审该仓库中这位作者尚未评审的开放 PR，以及后续新建或更新的 PR。{repo && (repo.canComment ? '发现问题时会发布评论。' : '评审意见仅保存在本地。')}不会自动批准或合并。</p>
      </>}
    </div>
    <div className="form-actions"><button className="btn" onClick={close}>取消</button>
      {available.length ? <button className="btn primary" disabled={busy} onClick={async () => {
        if (issue) { setAttempted(true); return }
        if (await change(project, author, 'enable')) close()
      }}>{existing.some(rule => rule.author === author) ? '重新开启' : '添加并开启'}</button>
        : <button className="btn primary" onClick={() => { close(); connect() }}>管理仓库</button>}
    </div>
  </Dialog>
}

export function AddReviewRule(props: AddProps) {
  const [open, setOpen] = useState(false)
  const { target, compact, rules, busy, change } = props
  const existing = target && rules.find(rule => rule.project === target.project && rule.author === target.author)
  if (existing && target) return compact ? <span className={`rule-indicator ${existing.enabled ? 'ok' : ''}`}>{existing.enabled && <Check size={12} />}自动评审已{existing.enabled ? '开启' : '关闭'}</span> :
    <div className="author-switch">自动评审<Toggle label={`自动评审 PR #${target.number} 的作者`} checked={existing.enabled} disabled={busy} onChange={value => change(target.project, target.author, value ? 'enable' : 'disable')} /></div>
  return <div className="rule-entry" onClick={event => event.stopPropagation()}>
    <button type="button" className={compact ? 'link inline-rule' : 'btn small'} aria-label={target ? `添加自动评审 · PR #${target.number}` : undefined} onClick={() => setOpen(true)}><Plus size={compact ? 12 : 15} />添加自动评审</button>
    {open && createPortal(<RuleDialog {...props} close={() => setOpen(false)} />, document.body)}
  </div>
}

export function ReviewRules(props: RuleProps) {
  const { rules, sources, change, busy } = props
  const count = rules.filter(rule => rule.enabled).length
  return <div className="review-rules">
    <div className="review-rules-head"><h2><CodeXml size={18} />我的评审</h2><AddReviewRule {...props} /></div>
    <p>{count ? `已开启 ${count} 条规则。` : '自动评审已关闭。'}每条规则只匹配一个仓库和一位 PR 作者，更改立即生效。</p>
    {rules.length > 0 && <div role="list" aria-label="自动评审规则">{rules.map(({ project, author, enabled }) => {
      const repo = sources.find(source => source.id === project)
      const name = repo?.authors.find(option => option.value === author)?.label || author
      const target = `${repo?.name || project} · ${name}`
      return <div className="review-rule" role="listitem" key={`${project}:${author}`}>
        <strong>{repo && <ProviderIcon provider={repo.provider} size={17} />}<span>{repo?.name || project}</span></strong>
        <span><UserRound size={15} /><span>{name}</span></span>
        <div className="rule-controls">
          <span>{!repo?.enabled ? '仓库已暂停' : enabled ? '已开启' : '已关闭'}</span>
          <Toggle label={`自动评审 ${target}`} disabled={busy || !enabled && !repo?.enabled} checked={enabled} onChange={value => change(project, author, value ? 'enable' : 'disable')} />
          <button className="icon-btn" disabled={busy} aria-label={`删除自动评审 ${target}`} title="删除规则，保留评审历史" onClick={() => change(project, author, 'delete')}><Trash2 size={16} /></button>
        </div>
      </div>
    })}</div>}
  </div>
}
