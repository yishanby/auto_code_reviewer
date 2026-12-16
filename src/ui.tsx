import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ArrowUpRight, Check, ChevronDown, CircleDashed, CircleMinus, LoaderCircle, UserRound, X } from 'lucide-react'
import { buildLabels, isTask, people, statusOf, type Build, type Person, type Provider, type WorkItem } from './domain'
import { itemLink, useApp } from './context'
import type { Question } from './assistant'
import { identityFor, repoKey, type Task } from './domain'
import { answerTarget } from './routing'

export function RepoPicker({ task }: { task: Task }) {
  const { state, setState, notify, go } = useApp()
  const [selected, setSelected] = useState('')
  const [remember, setRemember] = useState(true)
  const options = state.connections.repos.map(repo => {
    const writable = identityFor(state.connections, repo)?.access === 'write'
    return { value: repoKey(repo), label: `${repo.namespace}/${repo.repo}${writable ? '' : '（无写入权限）'}`, disabled: !writable }
  })
  if (options.every(option => option.disabled)) return <div className="answer-choices"><button className="btn small" onClick={() => go('repos')}>配置可写仓库</button></div>
  function confirm() {
    const now = Date.now()
    setState(previous => answerTarget(previous, task.id, selected, remember, now))
    notify('已确认目标仓库，Codex 将自动继续')
  }
  return <div className="repo-picker">
    <Select label="选择目标仓库" value={selected} options={[{ value: '', label: '选择目标仓库…' }, ...options]} onChange={setSelected} />
    {task.areaPath && <label title={task.areaPath}><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />记住该区域</label>}
    <button className="btn primary small" disabled={!options.some(option => option.value === selected && !option.disabled)} onClick={confirm}>确认仓库</button>
  </div>
}

export function AnswerChoices({ question, children }: { question: Question; children?: ReactNode }) {
  const { state, tellCodex, go } = useApp()
  if (isTask(question.item) && question.item.phase === 'routing') return <RepoPicker key={question.item.id} task={question.item} />
  const writable = identityFor(state.connections, question.item)?.access === 'write'
  return <div className="answer-choices">
    {writable ? question.choices.map((choice, index) => <button key={choice} className={`btn small ${index === 0 ? 'primary' : ''}`} onClick={() => tellCodex(question.item, choice, true)}>{choice}</button>)
      : <button className="btn small" onClick={() => go('repos')}>需要可写凭据</button>}
    {children}
  </div>
}

export function ProviderIcon({ provider, size = 20 }: { provider: Provider; size?: number }) {
  return <svg role="img" aria-label={provider} width={size} height={size} viewBox="0 0 24 24" className="provider-icon">
    <title>{provider}</title>
    {provider === 'GitHub'
      ? <path fill="#191d29" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
      : <path fill="#1476da" d="M0 8.877L2.247 5.91l8.405-3.416V.022l7.37 5.393L2.966 8.338v8.225L0 15.707zm24-4.45v14.651l-5.753 4.9-9.303-3.057v3.056l-5.978-7.416 15.057 1.798V5.415z" />}
  </svg>
}

export function Avatar({ person, size = 28 }: { person: Person | 'codex'; size?: number }) {
  if (person === 'codex') return <img src="/reviewflow.svg" width={size} height={size} alt="Codex" />
  const { name, photo } = people[person]
  return photo
    ? <img className="avatar" src={`/avatars/${photo}.jpg`} width={size} height={size} alt="" title={name} />
    : <span className="avatar generic" style={{ width: size, height: size }} title={name}><UserRound size={size * 0.64} /></span>
}

export function StatusPill({ pr }: { pr: WorkItem }) {
  const { tone, label } = statusOf(pr)
  return <span className={`status-pill ${tone}`}><i />{label}</span>
}

export function BuildState({ build, label }: { build: Build; label?: string }) {
  return <span className={`build-state ${build}`}>
    {build === 'passed' && <span className="build-glyph"><Check size={11} strokeWidth={3.2} /></span>}
    {build === 'failed' && <span className="build-glyph"><X size={11} strokeWidth={3.1} /></span>}
    {build === 'running' && <LoaderCircle size={16} strokeWidth={2.5} className="spin" />}
    {build === 'none' && <CircleDashed size={15} />}
    {label ?? buildLabels[build]}
  </span>
}

export function ExternalLink({ pr, text }: { pr: WorkItem; text?: boolean }) {
  const external = !isTask(pr) && pr.url
  const label = external ? `在 ${pr.provider} 打开 PR #${pr.number}` : `在新标签页打开示例${isTask(pr) ? '任务' : ' PR'} #${pr.number}`
  return <a className={`external-link ${text ? 'text-link' : ''}`} href={itemLink(pr)} target="_blank" rel="noopener noreferrer" title={label} aria-label={label} onClick={event => event.stopPropagation()}>
    {text && (external ? `前往 ${pr.provider}` : '单独打开')}<ArrowUpRight size={15} strokeWidth={2} />
  </a>
}

interface PopupProps {
  label: string
  trigger: ReactNode
  className?: string
  buttonClass?: string
  children: (close: () => void) => ReactNode
}

export function Popup({ label, trigger, className = '', buttonClass = '', children }: PopupProps) {
  const [opened, setOpened] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const id = useId()
  useEffect(() => {
    if (!opened) return
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpened(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpened(false)
        toggle.current?.focus()
      }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [opened])
  return <div className={`popup ${className}`} ref={root} onClick={event => event.stopPropagation()}>
    <button className={buttonClass} ref={toggle} aria-label={label} title={label} aria-expanded={opened} aria-controls={opened ? id : undefined} onClick={() => setOpened(!opened)}>{trigger}</button>
    {opened && <div id={id} className="popover">{children(() => setOpened(false))}</div>}
  </div>
}

export function Dialog({ title, children, close, drawer, className = '', actions }: {
  title: ReactNode; children: ReactNode; close: () => void; drawer?: boolean; className?: string; actions?: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  const pressed = useRef(false)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previous
      dialog.close()
    }
  }, [])
  return <dialog ref={ref} className={`${drawer ? 'drawer' : 'modal'} ${className}`} aria-labelledby={id}
    onPointerDown={event => { pressed.current = event.target === event.currentTarget }}
    onClick={event => { if (pressed.current && event.target === event.currentTarget) close() }}
    onCancel={event => { event.preventDefault(); close() }}>
    <div className="dialog-inside">
      <div className="dialog-header">
        <h2 id={id}>{title}</h2>
        {actions}
        <button className="icon-btn close" aria-label="关闭" onClick={close}><X size={19} /></button>
      </div>
      {children}
    </div>
  </dialog>
}

export function Select({ label, value, options, onChange, disabled, className = '' }: {
  label: string; value: string; options: { value: string; label: string; disabled?: boolean }[]; onChange: (value: string) => void; disabled?: boolean; className?: string
}) {
  return <span className={`select-wrap ${className}`}>
    <select aria-label={label} value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
      {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
    </select>
    <ChevronDown size={15} />
  </span>
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }) {
  return <button className="toggle" type="button" role="switch" aria-checked={checked} disabled={disabled} aria-label={label} onClick={() => onChange(!checked)}><span /></button>
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><CircleMinus size={26} strokeWidth={1.5} /><strong>{title}</strong>{children}</div>
}
