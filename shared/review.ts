export const reviewFocus = {
  correctness: '功能与边界',
  performance: '性能与并发',
  regression: '回归与测试',
} as const

export const reviewers = {
  astra: { engine: 'Codex', name: 'Astra 6.3', model: 'gpt-6.3-astra', focus: 'correctness' },
  neon: { engine: 'Codex', name: 'Gemini Neon', model: 'gemini-4-neon', focus: 'performance' },
  opus: { engine: 'Claude Code', name: 'Opus 5.5', model: 'claude-opus-5-5', focus: 'regression' },
} as const

export type Reviewer = keyof typeof reviewers
export interface ReviewPass {
  reviewer: Reviewer
  model: string
  focus: keyof typeof reviewFocus
}

export interface ReviewReport extends ReviewPass {
  state: 'running' | 'done' | 'waiting' | 'failed'
  summary: string
  count: number
}

export interface ModelCheck extends ReviewPass {
  error?: string
}

export const defaultPasses: ReviewPass[] = (Object.keys(reviewers) as Reviewer[]).map(reviewer => ({
  reviewer, model: reviewers[reviewer].model, focus: reviewers[reviewer].focus,
}))

export function reviewerName(pass: ReviewPass) {
  const preset = reviewers[pass.reviewer]
  return preset.model === pass.model ? preset.name : pass.model
}

export const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/

export function planIssue(passes: ReviewPass[]) {
  if (!passes.length) return '请至少选择一个模型，或切回本机 Codex。'
  if (passes.some(pass => !modelId.test(pass.model) || /:\/\/|\.\.|^(?:sk-|github_pat_|gh[pousr]_)/i.test(pass.model))) return '请填写有效的模型 ID，不要输入网址、命令或凭据。'
  if (new Set(passes.map(pass => pass.reviewer)).size !== passes.length) return '同一评审角色不能重复选择。'
  if (new Set(passes.map(pass => pass.focus)).size !== passes.length) return '请为每个模型选择不同的评审维度。'
  return ''
}
