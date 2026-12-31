import assert from 'node:assert/strict'
import { test } from 'node:test'
import { allFindingsResolved, compareFindings, currentReview, findingResolutionLabel, needsApproval, noFindings, openFindings, resolvedFindings, reviewRounds, reviewToken, summarizeFlightEvals } from '../shared/model'
import { defaultPasses, planIssue, reviewFocus, reviewFocusLabel, type ReviewPass, type ReviewReport } from '../shared/review'
import { claudeReviewArgs, localClaude, parseClaudeResult } from '../server/claude'
import { parseResult, promptFor, type AssistantRequest } from '../server/codex'
import { buildOcrRuleFile, ocrReviewArgs, parseOcrOutput } from '../server/ocr'
import { ingestPr, reconcile } from '../server/reconcile'
import { buildFlightEval, reviewPanel } from '../server/review'
import { completeReview, findingMarker, isEnglishProse, stripCodeSpans, syncFindingResolutions } from '../server/reviewer'
import { codeReviewSkillBody } from '../server/reviewSkill'
import { hash } from '../server/system'
import { answer, project, review, testStore } from './support'

function request(): AssistantRequest {
  return {
    kind: 'review', item: review(project()), writable: false, cwd: 'unused', history: [], patch: 'changed lines',
    comments: [], instruction: '', signal: new AbortController().signal, onStage() {}, onThread() {},
  }
}

test('review passes run full-spectrum English prompts, inject code-review skill, and reject malformed plans', () => {
  assert.equal(planIssue(defaultPasses), '')
  assert.ok(defaultPasses.every(pass => pass.focus === 'all'))
  assert.ok(planIssue([]))
  const [first, second] = defaultPasses
  // Multiple distinct models share focus='all' for independent full review (no division of labor).
  assert.equal(planIssue([first, second]), '')
  assert.ok(planIssue([first, { ...first }]))
  assert.ok(planIssue([{ ...first, focus: 'other' as ReviewPass['focus'] }]))
  for (const model of ['', 'model --shell', '--flags', 'https://example.invalid', '../file', 'bad\nvalue']) {
    assert.ok(planIssue([{ ...first, model }]))
  }
  assert.equal(reviewFocusLabel('all'), reviewFocus.all)
  assert.equal(reviewFocusLabel('correctness'), '功能与边界')
  assert.equal(reviewFocusLabel('performance'), '性能与并发')
  assert.equal(reviewFocusLabel('regression'), '回归与测试')

  const skill = codeReviewSkillBody()
  assert.match(skill, /Correctness & Edge Cases/)
  assert.match(skill, /Security & Trust Boundaries/)
  assert.match(skill, /False-Positive Gate/)
  assert.match(skill, /Priority Rubric/)

  for (const pass of defaultPasses) {
    const text = promptFor({ ...request(), pass })
    assert.match(text, /English only/)
    assert.match(text, /Independent full review/)
    assert.match(text, /Do NOT divide work/)
    assert.match(text, /False-Positive Gate/)
    assert.doesNotMatch(text, /用简体中文回答/)
    assert.doesNotMatch(text, /独立评审维度/)
    assert.doesNotMatch(text, /\p{Script=Han}/u)
    assert.match(text, /read-only task/i)
    assert.match(text, /changed lines/)
    if (pass.reviewer === 'opus') assert.match(text, /only have the supplied diff/)
    else assert.match(text, /read-only access to the repository worktree/)
  }
  assert.doesNotMatch(promptFor(request()), /独立评审维度/)
  assert.match(promptFor(request()), /English only/)
  assert.match(promptFor(request()), /False-Positive Gate/)
  assert.doesNotMatch(promptFor(request()), /\p{Script=Han}/u)
  assert.match(promptFor({ ...request(), kind: 'chat' }), /用简体中文回答/)
  assert.match(promptFor({ ...request(), item: review(project({ platform: 'local' })) }), /用简体中文回答/)
  assert.match(promptFor({ ...request(), item: review(project({ platform: 'local' })) }), /False-Positive Gate/)
})

test('store normalizes legacy per-dimension review rules to full review', context => {
  const store = testStore(context)
  store.put('config', {
    ...store.settings,
    reviewRules: [{
      project: 'p1', author: 'azure:user', enabled: true,
      passes: [
        { reviewer: 'astra', model: 'gpt-6.3-astra', focus: 'correctness' as ReviewPass['focus'] },
        { reviewer: 'neon', model: 'gemini-4-neon', focus: 'performance' as ReviewPass['focus'] },
      ],
    }],
  })
  assert.deepEqual(store.settings.reviewRules[0].passes, [
    { reviewer: 'astra', model: 'gpt-6.3-astra', focus: 'all' },
    { reviewer: 'neon', model: 'gemini-4-neon', focus: 'all' },
  ])
})

test('invalid review prose never starts publication, while English prose with non-Latin code examples is allowed', async context => {
  assert.equal(isEnglishProse('Repetitions of `दिन` and `दान` become identical tokens.'), true)
  assert.equal(isEnglishProse('Halfwidth Katakana `ｱｲｳｴｵ` is treated as one token.'), true)
  assert.equal(isEnglishProse('Missing check for:\n```ts\nconst msg = "用户不存在"\n```\nAdd a guard.'), true)
  assert.equal(isEnglishProse('The input 会导致重复邀请。'), false)
  assert.equal(isEnglishProse('`会导致重复邀请`'), false)
  assert.equal(isEnglishProse('Check `foo 会导致问题'), false)
  assert.equal(stripCodeSpans('Keep `दिन` and ``code ` ｱ`` prose').replace(/\s+/g, ' ').trim(), 'Keep and prose')

  const store = testStore(context)
  const item = review(project())
  const sent: string[] = []
  const client = { async checkHead() { return item.head }, async review(_item: typeof item, body: string) { sent.push(body) } }
  const run = (summary: string, text: string) => completeReview({
    store, item, client, commenting: true, stage() {}, assertCurrent() {}, refresh() {},
  }, answer({ summary, findings: [{ file: 'src/邀请.ts', line: 7, priority: 'P2', text }] }))
  await assert.rejects(run('评审摘要', 'Check the address.'), /英文/)
  await assert.rejects(run('Duplicate invites', 'The input 会导致重复邀请。'), /英文/)
  await assert.rejects(run('Duplicate invites', '`会导致重复邀请`'), /英文/)
  assert.equal(sent.length, 0)
  assert.equal(store.rows('publication').length, 0)
  await run('Unicode tokenization issue', 'Repetitions of `दिन` and `ｱｲｳｴｵ` collapse into identical tokens.')
  assert.equal(sent.length, 1)
  assert.match(sent[0], /^\[ReviewFlow\] Code Review\n\nUnicode tokenization issue\n\n\*\*P2\*\* `src\/邀请\.ts:7` Repetitions of `दिन` and `ｱｲｳｴｵ` collapse into identical tokens\.\n\n<!-- reviewflow:[a-f0-9]{24} -->$/)
})

test('seven findings produce seven threads, only on matching added lines, with no replay on retry', async context => {
  const store = testStore(context)
  const item = review(project())
  const sent: { body: string; location?: { file: string; line: number } }[] = []
  const client = {
    async checkHead() { return item.head },
    async review(_item: typeof item, body: string, location?: { file: string; line: number }) { sent.push({ body, location }) },
  }
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
    '@@ -1,2 +1,3 @@', ' context', '-old', '+new', '+more',
    '@@ -8 +9 @@', '-old', '+replacement',
    'diff --git a/b.ts b/b.ts', '--- a/b.ts', '+++ b/b.ts', '@@ -0,0 +1 @@', '+value',
  ].join('\n')
  const findings = [1, 2, 3, 9, 10, 1, 2].map((line, index) => ({
    file: index < 5 ? 'src\\a.ts' : 'b.ts', line, priority: 'P2' as const, text: `Problem ${index}`,
  }))
  const run = () => completeReview({ store, item, client, diff, commenting: true, stage() {}, assertCurrent() {}, refresh() {} }, answer({ findings }))
  findings[6].text = '最后一条'
  await assert.rejects(run(), /英文/)
  assert.equal(sent.length, 0)
  findings[6].text = 'Problem 6'
  await run()
  await run()
  assert.equal(sent.length, 7)
  assert.deepEqual(sent.map(row => row.location), [undefined, { file: 'src/a.ts', line: 2 }, { file: 'src/a.ts', line: 3 },
    { file: 'src/a.ts', line: 9 }, undefined, { file: 'b.ts', line: 1 }, undefined])
  assert.equal(new Set(sent.map(row => row.body.match(/<!-- reviewflow:(\w+) -->/)?.[1])).size, 7)
  for (const [index, { body }] of sent.entries()) assert.deepEqual(body.match(/Problem \d/g), [`Problem ${index}`])
})

test('a new HEAD interrupts remaining comments, confirmed posts are skipped and uncertain writes are not replayed', async context => {
  const store = testStore(context)
  const item = review(project())
  let head = item.head
  let posts = 0
  let refreshes = 0
  const client = {
    async checkHead() { return head },
    async review() {
      posts++
      if (posts === 1) head = 'c'.repeat(40)
      else throw Error('lost response')
    },
  }
  const findings = ['First issue', 'Second issue'].map(text => ({ file: 'src.ts', line: 1, priority: 'P2' as const, text }))
  const run = () => completeReview({ store, item, client, commenting: true, stage() {}, assertCurrent() {}, refresh() { refreshes++ } }, answer({ findings }))
  await assert.rejects(run(), /提交已变化/)
  assert.equal(posts, 1)
  assert.equal(refreshes, 1)
  head = item.head
  await assert.rejects(run(), /lost response/)
  await assert.rejects(run(), /没有收到确认/)
  findings.reverse()
  await assert.rejects(run(), /已变化/)
  assert.equal(posts, 2)
})

test('a legacy summary receipt prevents re-posting the revision as individual comments', async context => {
  const store = testStore(context)
  const item = review(project())
  store.put('publication', { id: hash(`review:${item.id}:${reviewToken(item)}`), state: 'sent' })
  const client = { async checkHead() { return item.head }, async review() { assert.fail('duplicate post') } }
  const result = await completeReview({ store, item, client, commenting: true, stage() {}, assertCurrent() {}, refresh() {} },
    answer({ findings: [{ file: 'src.ts', line: 3, priority: 'P1', text: 'Existing finding' }] }))
  assert.match(result.note!, /未重复/)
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

test('parallel review preserves each finding, its original priority and reviewer in deterministic order', async () => {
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
  assert.deepEqual(merged.findings.map(f => [f.priority, f.reviewers]), [
    ['P1', ['neon']], ['P2', ['astra']], ['P2', ['astra']], ['P2', ['opus']],
  ])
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

test('multi-round review history persists across commits, records failures and compares findings', async t => {
  const store = testStore(t)
  const repo = project()
  store.put('project', repo)
  const head1 = '1'.repeat(40)
  const head2 = '2'.repeat(40)
  const f1 = { file: 'src/a.ts', line: 10, priority: 'P1' as const, text: 'Null dereference on user' }
  const f2 = { file: 'src/b.ts', line: 20, priority: 'P2' as const, text: 'Missing retry backoff' }
  const f3 = { file: 'src/c.ts', line: 5, priority: 'P3' as const, text: 'Unbounded cache growth' }
  const pr1 = review(repo, { head: head1, findings: [f1, f2], reviewed: `${head1}:main`, summary: 'Legacy round 1', state: 'done', note: '2 条评审建议' })
  store.put('item', pr1)

  // Legacy already-reviewed PR surfaces its round even before a new commit arrives.
  assert.equal(reviewRounds(pr1).length, 1)
  assert.equal(reviewRounds(pr1)[0].head, head1)

  // New commit triggers ingestPr: legacy round is preserved in reviewHistory while current findings reset.
  const pr2Remote = review(repo, { head: head2 })
  ingestPr(store, pr2Remote, repo)
  const afterUpdate = store.get('item', pr1.id)!
  assert.equal(afterUpdate.findings, undefined)
  assert.equal(afterUpdate.reviewHistory?.length, 1)
  assert.equal(afterUpdate.reviewHistory![0].head, head1)
  assert.equal(afterUpdate.reviewHistory![0].findings.length, 2)

  // A failed round on head2 is recorded without corrupting previousHead for the subsequent completed round.
  const failed = await completeReview(
    { store, item: afterUpdate, job: { id: 'job-fail', automatic: true }, commenting: false, stage() {}, assertCurrent() {}, refresh() {} },
    answer(), [{ ...defaultPasses[0], state: 'failed', summary: 'Timeout', count: 0 }],
  )
  assert.equal(failed.state, 'failed')
  assert.equal(failed.patch.reviewHistory?.length, 2)
  assert.equal(failed.patch.reviewHistory![1].state, 'failed')
  assert.equal(failed.patch.reviewHistory![1].previousHead, head1)
  const afterFail = { ...afterUpdate, ...failed.patch }

  // Round 3 succeeds on head2: f1 fixed, f2 still open, f3 newly added.
  const completed = await completeReview(
    { store, item: afterFail, job: { id: 'job-ok', automatic: false }, commenting: false, stage() {}, assertCurrent() {}, refresh() {} },
    answer({ summary: 'Round 2 done', findings: [f2, f3] }), [{ ...defaultPasses[0], state: 'done', summary: 'Checked', count: 2 }],
  )
  assert.equal(completed.state, 'done')
  const history = completed.patch.reviewHistory!
  assert.equal(history.length, 3)
  assert.equal(history[2].round, 3)
  assert.equal(history[2].previousHead, head1)
  assert.equal(history[2].head, head2)
  assert.equal(history[2].automatic, false)

  const delta = compareFindings(history[0].findings, history[2].findings)
  assert.deepEqual(delta.fixed.map(f => f.file), ['src/a.ts'])
  assert.deepEqual(delta.open.map(f => f.file), ['src/b.ts'])
  assert.deepEqual(delta.added.map(f => f.file), ['src/c.ts'])
})

test('remote thread resolutions sync to findings via markers, handle reopen, and keep approval safeguards intact', context => {
  const store = testStore(context)
  const repo = project({ platform: 'azure', slug: 'org/team/repo' })
  store.put('project', repo)
  const head = 'a'.repeat(40)
  const token = `${head}:main`
  const pr = review(repo, {
    head, target: 'main', reviewed: token, state: 'done', note: '3 条评审建议已发布', myApproval: 'pending',
    findings: [
      { file: 'src/a.ts', line: 10, priority: 'P2', text: 'First issue' },
      { file: 'src/b.ts', line: 20, priority: 'P3', text: 'Second issue' },
      { file: 'src/c.ts', line: 30, priority: 'P3', text: 'Third issue' },
    ],
    reviewHistory: [{
      round: 1, token, head, base: '1'.repeat(40), finished: 1000, state: 'done', note: '3 条评审建议已发布', published: true,
      findings: [
        { file: 'src/a.ts', line: 10, priority: 'P2', text: 'First issue' },
        { file: 'src/b.ts', line: 20, priority: 'P3', text: 'Second issue' },
        { file: 'src/c.ts', line: 30, priority: 'P3', text: 'Third issue' },
      ],
    }],
  })
  store.put('item', pr)

  const m0 = findingMarker(pr.id, token, 0)
  const m1 = findingMarker(pr.id, token, 1)
  const m2 = findingMarker(pr.id, token, 2)

  // Spoofed marker in a non-ReviewFlow reply must be ignored.
  const spoofed = syncFindingResolutions(pr, [{
    id: '99:1', thread: '99', author: 'Author', body: `Closing <!-- reviewflow:${m0} -->`,
    location: 'src/a.ts:10', updated: 10, incoming: false, resolved: true, threadStatus: 'closed',
  }])
  assert.equal(openFindings(spoofed).length, 3)

  // Partial resolution via deferred findingThreads during reconcile.
  const threadsPartial = [
    { id: '1:1', thread: '1', author: 'Me', body: `[ReviewFlow] Code Review\n\n**P2** \`src/a.ts:10\` First\n\n<!-- reviewflow:${m0} -->`, location: 'src/a.ts:10', updated: 20, incoming: false, resolved: true, threadStatus: 'closed' as const, link: 'https://dev.azure.com/org/team/_git/repo/pullrequest/1?discussionId=1' },
    { id: '2:1', thread: '2', author: 'Me', body: `[ReviewFlow] Code Review\n\n**P3** \`src/b.ts:20\` Second\n\n<!-- reviewflow:${m1} -->`, location: 'src/b.ts:20', updated: 21, incoming: false, resolved: true, threadStatus: 'wontFix' as const, link: 'https://dev.azure.com/org/team/_git/repo/pullrequest/1?discussionId=2' },
    { id: '3:1', thread: '3', author: 'Me', body: `[ReviewFlow] Code Review\n\n**P3** \`src/c.ts:30\` Third\n\n<!-- reviewflow:${m2} -->`, location: 'src/c.ts:30', updated: 22, incoming: false, resolved: false, threadStatus: 'active' as const, link: 'https://dev.azure.com/org/team/_git/repo/pullrequest/1?discussionId=3' },
  ]
  reconcile(store, [{
    project: repo, tasks: [], tasksRead: false,
    prs: [review(repo, { head, target: 'main', detailsDeferred: true, myApproval: 'pending' })],
    findingThreads: new Map([[pr.id, threadsPartial]]),
  }])
  const afterPartial = store.get('item', pr.id)!
  assert.equal(openFindings(afterPartial).length, 1)
  assert.equal(resolvedFindings(afterPartial).length, 2)
  assert.equal(allFindingsResolved(afterPartial), false)
  assert.equal(afterPartial.findings![0].resolution, 'closed')
  assert.equal(afterPartial.findings![1].resolution, 'wontFix')
  assert.equal(afterPartial.findings![2].resolved, false)
  assert.equal(afterPartial.note, '1 条待解决 · 2 条已解决')
  assert.equal(afterPartial.reviewHistory![0].findings[0].resolved, true)

  // A subsequent deferred sync without findingThreads preserves already-synced resolution state.
  reconcile(store, [{
    project: repo, tasks: [], tasksRead: false,
    prs: [review(repo, { head, target: 'main', detailsDeferred: true, myApproval: 'pending' })],
  }])
  assert.equal(resolvedFindings(store.get('item', pr.id)!).length, 2)

  // All three threads resolved on remote -> allFindingsResolved is true, yet noFindings/needsApproval remain false.
  const threadsAll = [
    ...threadsPartial.slice(0, 2),
    { ...threadsPartial[2], resolved: true, threadStatus: 'fixed' as const },
  ]
  reconcile(store, [{
    project: repo, tasks: [], tasksRead: false,
    prs: [review(repo, { head, target: 'main', comments: threadsAll, detailsDeferred: false, myApproval: 'pending' })],
  }])
  const afterAll = store.get('item', pr.id)!
  assert.equal(openFindings(afterAll).length, 0)
  assert.equal(resolvedFindings(afterAll).length, 3)
  assert.equal(allFindingsResolved(afterAll), true)
  assert.equal(afterAll.note, '3 条评审建议已全部解决')
  assert.equal(findingResolutionLabel(afterAll.findings![0].resolution), 'Closed')
  assert.equal(findingResolutionLabel(afterAll.findings![1].resolution), "Won't Fix")
  assert.equal(findingResolutionLabel(afterAll.findings![2].resolution), 'Fixed')
  assert.equal(noFindings(afterAll), false)
  assert.equal(needsApproval(afterAll), false)

  // Reopening a thread on remote clears its resolved flag and restores open count.
  const reopened = [
    { ...threadsAll[0], resolved: false, threadStatus: 'active' as const },
    ...threadsAll.slice(1),
  ]
  reconcile(store, [{
    project: repo, tasks: [], tasksRead: false,
    prs: [review(repo, { head, target: 'main', comments: reopened, detailsDeferred: false, myApproval: 'pending' })],
  }])
  const afterReopen = store.get('item', pr.id)!
  assert.equal(openFindings(afterReopen).length, 1)
  assert.equal(afterReopen.findings![0].resolved, false)
  assert.equal(afterReopen.findings![0].resolution, undefined)
  assert.equal(afterReopen.note, '1 条待解决 · 2 条已解决')
})

test('OCR output parser maps severities, enforces coverage gate, and builds English rule/CLI args', () => {
  const parsed = parseOcrOutput(JSON.stringify({
    status: 'complete',
    summary: { files_reviewed: 2, comments: 3, total_tokens: 14500, budget_exceeded: false },
    manifest: { terminal_state: 'complete', coverage: { selected: [{}, {}], completed: [{}, {}], failed: [], excluded: [] } },
    comments: [
      { path: './src\\a.ts', start_line: 12, end_line: 14, severity: 'critical', category: 'bug', content: 'P1: Off-by-one read past array bounds.' },
      { path: 'src/b.ts', start_line: 0, end_line: 9, severity: 'medium', category: 'performance', content: 'Repeated regex compilation inside loop.' },
      { path: 'src/c.ts', severity: 'low', content: 'Unused fallback branch.' },
    ],
  }))
  assert.deepEqual(parsed.findings, [
    { file: 'src/a.ts', line: 12, priority: 'P1', text: 'Off-by-one read past array bounds.' },
    { file: 'src/b.ts', line: 9, priority: 'P2', text: 'Repeated regex compilation inside loop.' },
    { file: 'src/c.ts', line: 1, priority: 'P3', text: 'Unused fallback branch.' },
  ])
  assert.deepEqual(parsed.meta, { totalTokens: 14500, filesReviewed: 2, coverageComplete: true })

  // Incomplete coverage or budget exceeded must fail closed so clean approval is never falsely unlocked.
  assert.throws(() => parseOcrOutput(JSON.stringify({
    status: 'complete',
    summary: { files_reviewed: 1, budget_exceeded: true },
    manifest: { terminal_state: 'complete', coverage: { failed: [{ path: 'big.ts', reason: 'budget' }] } },
    comments: [],
  })), /未覆盖/)
  assert.throws(() => parseOcrOutput(JSON.stringify({ status: 'failed', message: 'timeout', comments: [] })), /未完整完成/)

  const ruleJson = JSON.parse(buildOcrRuleFile(true))
  assert.equal(ruleJson.rules[0].path, '**/*')
  assert.equal(ruleJson.rules[0].merge_system_rule, true)
  assert.match(ruleJson.rules[0].rule, /English prose/)
  assert.match(ruleJson.rules[0].rule, /False-Positive Gate/)

  const args = ocrReviewArgs({
    repoDir: '/tmp/repo', outFile: '/tmp/out.json', ruleFile: '/tmp/rule.json',
    backgroundFile: '/tmp/bg.md', from: 'base123', to: 'head456', model: 'gemini-4-neon', effort: 'high',
  })
  assert.ok(args.includes('--from') && args.includes('base123') && args.includes('--to') && args.includes('head456'))
  assert.ok(args.includes('--model') && args.includes('gemini-4-neon') && args.includes('--effort') && args.includes('high'))
  assert.ok(args.includes('--rule') && args.includes('/tmp/rule.json'))
})

test('Flight evaluation compares baseline vs OCR arms, computes overlap/inline rate, and aggregates across PRs', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts',
    '@@ -1,2 +1,4 @@', ' ctx', '+added line 2', '+added line 3', '+added line 4',
  ].join('\n')
  const evaluation = buildFlightEval({
    head: 'a'.repeat(40), effort: 'medium', diff,
    baseline: {
      durationMs: 12000,
      result: answer({
        findings: [
          { file: 'src/a.ts', line: 2, priority: 'P1', text: 'Null dereference' },
          { file: 'src/a.ts', line: 10, priority: 'P3', text: 'Baseline-only finding' },
        ],
      }),
    },
    ocr: {
      durationMs: 18500,
      result: {
        ...answer({
          findings: [
            { file: 'src/a.ts', line: 2, priority: 'P1', text: 'Null dereference' },
            { file: 'src/a.ts', line: 3, priority: 'P2', text: 'OCR-only race condition' },
          ],
        }),
        meta: { totalTokens: 21000, filesReviewed: 1, coverageComplete: true },
      },
    },
  })
  assert.equal(evaluation.baseline.inlineMatches, 1)
  assert.equal(evaluation.ocr.inlineMatches, 2)
  assert.deepEqual(evaluation.baseline.priorityCounts, { P1: 1, P2: 0, P3: 1 })
  assert.deepEqual(evaluation.ocr.priorityCounts, { P1: 1, P2: 1, P3: 0 })
  assert.deepEqual(evaluation.overlap, { shared: 1, baselineOnly: 1, ocrOnly: 1 })
  assert.equal(evaluation.ocr.totalTokens, 21000)

  const repo = project()
  const summary = summarizeFlightEvals([review(repo, { flightEval: evaluation })])!
  assert.equal(summary.prs, 1)
  assert.equal(summary.ocrSucceeded, 1)
  assert.equal(summary.baselineFindings, 2)
  assert.equal(summary.ocrFindings, 2)
  assert.equal(summary.shared, 1)
  assert.equal(summary.totalOcrTokens, 21000)
})
