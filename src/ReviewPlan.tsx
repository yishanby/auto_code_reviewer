import { useState } from 'react'
import { ChevronDown, Layers, LoaderCircle, Monitor } from 'lucide-react'
import { defaultPasses, modelId, planIssue, reviewers, reviewerName, reviewFocus, type ModelCheck, type ReviewPass } from '../shared/review'
import { Select } from './ui'

const dimensions = Object.entries(reviewFocus).map(([value, label]) => ({ value, label }))

export type TestModels = (passes: ReviewPass[]) => Promise<ModelCheck[] | null>

export function ReviewPlan({ passes, change, claude, testModels }: {
  passes?: ReviewPass[]; change: (passes?: ReviewPass[]) => void; claude?: string; testModels?: TestModels
}) {
  const [testing, setTesting] = useState(false)
  const [results, setResults] = useState<ModelCheck[]>([])
  const checks = results.filter(result => passes?.some(pass => pass.reviewer === result.reviewer && pass.model === result.model && pass.focus === result.focus))
  async function test() {
    if (!testModels || !passes || planIssue(passes)) return
    setTesting(true)
    setResults([])
    try { setResults(await testModels(passes) ?? []) } finally { setTesting(false) }
  }
  function toggle(preset: ReviewPass, checked: boolean) {
    if (!passes) return
    if (!checked) return change(passes.filter(pass => pass.reviewer !== preset.reviewer))
    const free = defaultPasses.filter(option => !passes.some(pass => pass.focus === option.focus))
    const focus = free.find(option => option.focus === preset.focus)?.focus ?? free[0].focus
    change([...passes, { ...preset, focus }])
  }
  function assign(selected: ReviewPass, focus: ReviewPass['focus']) {
    change(passes?.map(pass => pass === selected ? { ...pass, focus } : pass.focus === focus ? { ...pass, focus: selected.focus } : pass))
  }
  return <fieldset disabled={testing} className="review-plan">
    <div className="platform-select" role="group" aria-label="评审模式">
      <button type="button" aria-pressed={!passes} onClick={() => change()}><Monitor size={16} />本机 Codex</button>
      <button type="button" aria-pressed={!!passes} onClick={() => change(passes ?? defaultPasses)}><Layers size={16} />多模型分工</button>
    </div>
    {passes && <>
      <div className="review-dimensions">{defaultPasses.map(preset => {
        const pass = passes.find(entry => entry.reviewer === preset.reviewer)
        const { name, engine } = reviewers[preset.reviewer]
        const result = checks.find(check => check.reviewer === preset.reviewer)
        return <div className="dimension-row" key={preset.reviewer}>
          <label><input type="checkbox" checked={!!pass} onChange={event => toggle(preset, event.target.checked)} />
            <span>{name}<small>{engine}{result && <span className={result.error ? 'check-failed' : 'ok'}> · {result.error ? '失败' : '可用'}</span>}</small></span>
          </label>
          <Select label={`${name} 的评审维度`} value={pass?.focus ?? preset.focus} disabled={!pass} options={dimensions}
            onChange={focus => pass && assign(pass, focus as ReviewPass['focus'])} />
        </div>
      })}</div>
      {!!passes.length && <details className="model-ids"><summary><ChevronDown size={14} />配置模型 ID</summary>
        {passes.map(pass => <label key={pass.reviewer}>{reviewers[pass.reviewer].name}
          <input aria-label={`${reviewers[pass.reviewer].name} 模型 ID`} spellCheck={false} maxLength={120} autoComplete="off"
            value={pass.model} aria-invalid={!modelId.test(pass.model)} placeholder={reviewers[pass.reviewer].model}
            onChange={event => change(passes.map(entry => entry === pass ? { ...entry, model: event.target.value.trim() } : entry))} />
        </label>)}
      </details>}
      {testModels && !!passes.length && <div className="model-test">
        <button type="button" className="link" disabled={!!planIssue(passes)} onClick={test}>{testing && <LoaderCircle size={14} className="spin" />}{testing ? '检测中…' : '测试模型'}</button>
        <span>只发送内置样例，会消耗模型额度</span>
      </div>}
      {checks.some(check => check.error) && <div className="model-errors" role="alert">
        {checks.map(check => check.error && <p key={check.reviewer}>{reviewerName(check)}：{check.error}</p>)}
        <p>可修改模型 ID 后重试，或取消勾选不可用的模型。</p>
      </div>}
      {claude === '不可用' && passes.some(pass => pass.reviewer === 'opus') && <p className="error" role="alert">本机未检测到 Claude Code，请先安装或取消勾选 Opus。</p>}
      <p>每轮向所选的 {passes.length} 个模型发送 PR 信息与代码差异。请确认仓库允许使用这些服务。任一失败都不会标记为无发现。</p>
    </>}
  </fieldset>
}
