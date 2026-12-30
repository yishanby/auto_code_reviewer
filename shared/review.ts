export const reviewFocus = {
  all: '全面评审',
} as const

export const legacyReviewFocus = {
  correctness: '功能与边界',
  performance: '性能与并发',
  regression: '回归与测试',
} as const

export type ReviewFocus = keyof typeof reviewFocus
export type LegacyReviewFocus = keyof typeof legacyReviewFocus
export type AcceptedReviewFocus = ReviewFocus | LegacyReviewFocus

export const acceptedReviewFocuses = [...Object.keys(reviewFocus), ...Object.keys(legacyReviewFocus)] as [AcceptedReviewFocus, ...AcceptedReviewFocus[]]

export function reviewFocusLabel(focus?: string) {
  if (!focus || focus in reviewFocus) return reviewFocus.all
  return legacyReviewFocus[focus as LegacyReviewFocus] ?? reviewFocus.all
}

export const reviewers = {
  astra: { engine: 'Codex', name: 'Astra 6.3', model: 'gpt-6.3-astra', focus: 'all' as const },
  neon: { engine: 'Codex', name: 'Gemini Neon', model: 'gemini-4-neon', focus: 'all' as const },
  opus: { engine: 'Claude Code', name: 'Opus 5.5', model: 'claude-opus-5-5', focus: 'all' as const },
} as const

export type Reviewer = keyof typeof reviewers
export interface ReviewPass {
  reviewer: Reviewer
  model: string
  focus: ReviewFocus
}

export interface ReviewReport extends Omit<ReviewPass, 'focus'> {
  focus: AcceptedReviewFocus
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

export function normalizeReviewPass(pass: Omit<ReviewPass, 'focus'> & { focus?: AcceptedReviewFocus }): ReviewPass {
  return { reviewer: pass.reviewer, model: pass.model, focus: 'all' }
}

export function normalizeReviewPasses(passes?: (Omit<ReviewPass, 'focus'> & { focus?: AcceptedReviewFocus })[]): ReviewPass[] | undefined {
  return passes?.map(normalizeReviewPass)
}

export function reviewerName(pass: Pick<ReviewPass, 'reviewer' | 'model'>) {
  const preset = reviewers[pass.reviewer]
  return preset.model === pass.model ? preset.name : pass.model
}

export const modelId = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/

export function planIssue(passes: ReviewPass[]) {
  if (!passes.length) return '请至少选择一个模型，或切回本机 Codex。'
  if (passes.some(pass => !modelId.test(pass.model) || /:\/\/|\.\.|^(?:sk-|github_pat_|gh[pousr]_)/i.test(pass.model))) return '请填写有效的模型 ID，不要输入网址、命令或凭据。'
  if (new Set(passes.map(pass => pass.reviewer)).size !== passes.length) return '同一评审角色不能重复选择。'
  if (passes.some(pass => !(pass.focus in reviewFocus))) return '不支持的评审范围。'
  return ''
}
