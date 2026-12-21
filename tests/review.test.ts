import assert from 'node:assert/strict'
import { test } from 'node:test'
import { currentReview, needsApproval, noFindings, reviewToken } from '../shared/model'
import { defaultPasses, planIssue, reviewFocus, type ReviewReport } from '../shared/review'
import { claudeReviewArgs, localClaude, parseClaudeResult } from '../server/claude'
import { parseResult, promptFor, type AssistantRequest } from '../server/codex'
import { reviewPanel } from '../server/review'
import { completeReview } from '../server/reviewer'
import { answer, project, review, testStore } from './support'

function request(): AssistantRequest {
  return {
    kind: 'review', item: review(project()), writable: false, cwd: 'unused', history: [], patch: 'changed lines',
    comments: [], instruction: '', signal: new AbortController().signal, onStage() {}, onThread() {},
  }
}

test('review passes have distinct prompts and reject malformed or redundant assignments', () => {
  assert.equal(planIssue(defaultPasses), '')
  assert.ok(planIssue([]))
  const [first, second] = defaultPasses
  assert.ok(planIssue([first, { ...second, focus: first.focus }]))
  assert.ok(planIssue([first, { ...first, focus: second.focus }]))
  for (const model of ['', 'model --shell', '--flags', 'https://example.invalid', '../file', 'bad\nvalue']) {
    assert.ok(planIssue([{ ...first, model }]))
  }
  for (const pass of defaultPasses) {
    const text = promptFor({ ...request(), pass })
    assert.match(text, /English only/)
    assert.doesNotMatch(text, /用简体中文回答/)
    assert.ok(text.includes(reviewFocus[pass.focus]))
    assert.match(text, /只读任务/)
    assert.match(text, /changed lines/)
  }
  assert.doesNotMatch(promptFor(request()), /独立评审维度/)
  assert.match(promptFor(request()), /English only/)
  assert.match(promptFor({ ...request(), kind: 'chat' }), /用简体中文回答/)
  assert.match(promptFor({ ...request(), item: review(project({ platform: 'local' })) }), /用简体中文回答/)
})

test('invalid review prose never starts publication and an English retry preserves the file location', async context => {
  const store = testStore(context)
  const item = review(project())
  const sent: string[] = []
  const client = { async checkHead() { return item.head }, async review(_item: typeof item, body: string) { sent.push(body) } }
  const run = (summary: string, text: string) => completeReview({
    store, item, client, commenting: true, stage() {}, assertCurrent() {}, refresh() {},
  }, answer({ summary, findings: [{ file: 'src/邀请.ts', line: 7, priority: 'P2', text }] }))
  await assert.rejects(run('评审摘要', 'Check the address.'), /英文/)
  await assert.rejects(run('Duplicate invites', 'The input 会导致重复邀请。'), /英文/)
  assert.equal(sent.length, 0)
  assert.equal(store.rows('publication').length, 0)
  await run('Duplicate invites', 'Check the address.')
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^\[ReviewFlow\] Code Review\n\nDuplicate invites\n\n- \*\*P2\*\* `src\/邀请.ts:7` Check the address\.\n\n<!-- reviewflow:[a-f0-9]{24} -->$/)
})

test('Claude Code is tool-free and accepts only a successful structured review', async () => {
  const pass = defaultPasses[2]
  const args = claudeReviewArgs(pass.model)
  assert.equal(args[args.indexOf('--model') + 1], pass.model)
  assert.equal(args[args.indexOf('--tools') + 1], '')
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk')
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user')
  assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).disableAllHooks, true)
  assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'))
  assert.equal(JSON.parse(args[args.indexOf('--json-schema') + 1]).$schema, undefined)
  const envelope = { type: 'result', subtype: 'success', is_error: false, structured_output: answer() }
  assert.deepEqual(parseClaudeResult(JSON.stringify(envelope)), answer())
  for (const patch of [{ is_error: true }, { subtype: 'error' }, { structured_output: {} }, { structured_output: undefined, result: 'no issues' }]) {
    assert.throws(() => parseClaudeResult(JSON.stringify({ ...envelope, ...patch })))
  }
  assert.deepEqual(parseResult('```json\n' + JSON.stringify(answer()) + '\n```'), answer())
  assert.throws(() => parseResult('No findings'))
  await assert.rejects(localClaude({ ...request(), pass, writable: true }), /只读/)
  await assert.rejects(localClaude({ ...request(), pass, thread: 'codex' }), /只读/)
  await assert.rejects(localClaude({ ...request(), pass, kind: 'chat' }), /只读/)
  await assert.rejects(localClaude({ ...request(), pass, patch: 'x'.repeat(90001) }), /拆分 PR/)
})

test('parallel review collates results deterministically, retaining provenance and the strongest priority', async () => {
  const started: string[] = []
  const progress: ReviewReport[][] = []
  const release = Promise.withResolvers<void>()
  const running = reviewPanel(defaultPasses, async pass => {
    started.push(pass.reviewer)
    if (pass.reviewer === 'astra') await release.promise
    const duplicate = { file: './src/invite.ts', line: 7, priority: 'P2' as const, text: 'Missing dedupe.' }
    if (pass.reviewer === 'neon') return answer({ findings: [{ ...duplicate, priority: 'P1', file: 'src\\invite.ts', text: 'Missing   dedupe' }] })
    if (pass.reviewer === 'opus') return answer({ findings: [{ ...duplicate, text: 'Incorrect return value' }] })
    return answer({ findings: [duplicate, duplicate] })
  }, reports => progress.push(reports))
  assert.deepEqual(started, ['astra', 'neon', 'opus'])
  release.resolve()
  const merged = await running
  assert.equal(progress.length, 4)
  assert.ok(progress[0].every(report => report.state === 'running'))
  assert.ok(progress.at(-1)!.every(report => report.state === 'done'))
  assert.equal(merged.findings.length, 2)
  assert.equal(merged.findings[0].priority, 'P1')
  assert.deepEqual(merged.findings[0].reviewers, ['astra', 'neon'])
  assert.deepEqual(merged.findings[1].reviewers, ['opus'])
  assert.match(merged.summary, /Astra 6.3[\s\S]+Gemini Neon[\s\S]+Opus 5.5/)
})

test('failed, incomplete and waiting review panels never unlock the clean-review shortcut', async () => {
  let reports: ReviewReport[] = []
  const result = await reviewPanel(defaultPasses, async pass => {
    if (pass.reviewer === 'neon') throw new Error('model unavailable')
    if (pass.reviewer === 'opus') return answer({ question: 'Is this intentional?', choices: ['yes', 'no'] })
    return answer()
  }, progress => { reports = progress })
  assert.deepEqual(reports.map(report => report.state), ['done', 'failed', 'waiting'])
  assert.match(result.question, /Opus 5.5.*intentional/)
  assert.deepEqual(result.choices, ['yes', 'no'])
  const item = review(project(), { state: 'done', findings: [], myApproval: 'pending' })
  item.reviewed = reviewToken(item)
  for (const reviewReports of [[], reports, reports.slice(1), [reports[2]], [{ ...reports[0], state: 'running' as const }]]) {
    assert.equal(currentReview({ ...item, reviewReports }), false)
    assert.equal(needsApproval({ ...item, reviewReports }), false)
  }
  assert.equal(noFindings({ ...item, reviewReports: [{ ...reports[0], count: 1 }] }), false)
  assert.equal(needsApproval({ ...item, reviewReports: [reports[0]] }), true)
})
