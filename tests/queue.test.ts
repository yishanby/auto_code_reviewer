import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Store } from '../server/store'
import { assign, reconcile } from '../server/reconcile'
import { autoReviews, needsApproval, noFindings, reviewAuthorKey, reviewToken, visibleInReviewList } from '../shared/model'
import { initialize } from '../server/providers/api'
import { allowedBranch, once } from '../server/publish'
import { directory, feed, project, review, ruleFor, testStore } from './support'

test('scoped review list and automatic queue use a rolling 14-day creation-or-commit window', context => {
  const store = testStore(context)
  const repo = project()
  const now = Date.parse('2026-12-21T00:45:00Z')
  context.mock.method(Date, 'now', () => now)
  const cutoff = now - 14 * 86400000
  const old = review(repo, { id: 'old', createdAt: cutoff - 1, lastCommitAt: cutoff - 1, updated: now, myApproval: 'pending' })
  const created = { ...old, id: 'created', createdAt: cutoff }
  const committed = { ...old, id: 'committed', lastCommitAt: cutoff }
  const unknown = { ...old, id: 'unknown', lastCommitAt: undefined }
  const settings = { ...store.settings, onlyAutoReviews: true, reviewRules: [ruleFor(old)] }
  store.put('config', settings)
  const prs = [old, created, committed, unknown]
  reconcile(store, [feed(repo, prs)])
  assert.deepEqual(store.rows('run').map(job => job.item), ['created', 'committed'])
  assert.deepEqual(prs.filter(pr => visibleInReviewList(pr, settings)).map(pr => pr.id), ['created', 'committed'])
  assert.equal(visibleInReviewList(committed, settings, now + 1), false)
  const pending = { ...old, state: 'done' as const, findings: [], reviewed: reviewToken(old) }
  assert.ok(needsApproval(pending))
  assert.equal(visibleInReviewList(pending, settings), false)
  assert.equal(visibleInReviewList({ ...old, kind: 'mine' }, settings), true)
  assert.equal(visibleInReviewList(old, { ...settings, onlyAutoReviews: false }), true)
})

test('automatic reviews default to off, including legacy all-author and unscoped settings', context => {
  const store = testStore(context)
  const repo = project()
  const pr = review(repo)
  assert.deepEqual(store.settings.reviewRules, [])
  assert.equal(store.settings.autoReviewLocal, false)
  for (const authors of [[], ['Taylor'], ['*'], ['github:taylor']]) {
    const legacy = { ...store.settings, autoReview: true, authors }
    Reflect.deleteProperty(legacy, 'reviewRules')
    store.put('config', legacy)
    assert.deepEqual(store.settings.reviewRules, [])
    reconcile(store, [feed(repo, [pr])])
    assert.equal(store.rows('run').length, 0)
    assert.equal(store.get('item', pr.id)?.state, 'ignored')
  }
  assert.equal(autoReviews(pr, store.settings), false)
})

test('review selection uses the platform account, not display names, own PRs or local comparisons', context => {
  const store = testStore(context)
  const github = project()
  const azure = project({ id: 'azure', platform: 'azure' })
  const first = review(github, { author: 'Taylor', authorId: 'TAYLOR' })
  const second = review(azure, { author: 'Taylor', authorId: 'TAYLOR' })
  const different = review(azure, { id: 'same-name', author: 'Taylor', authorId: 'OTHER' })
  const unknown = review(github, { id: 'no-user', author: 'unknown', authorId: 'unknown' })
  assert.equal(reviewAuthorKey(first), 'github:taylor')
  assert.equal(reviewAuthorKey(second), 'azure:taylor')
  assert.equal(reviewAuthorKey(unknown), '')
  assert.equal(reviewAuthorKey({ ...first, kind: 'mine' }), '')
  assert.equal(reviewAuthorKey({ ...first, kind: 'issue' }), '')
  assert.equal(reviewAuthorKey({ ...second, authorId: undefined }), '')
  const settings = { ...store.settings, reviewRules: [ruleFor(first)] }
  store.put('config', settings)
  assert.equal(autoReviews({ ...first, platform: 'local' }, settings), false)
  const another = project({ id: 'another', slug: 'example/another' })
  const sameAuthor = review(another, { author: 'TAYLOR' })
  const sync = () => reconcile(store, [feed(github, [first, unknown]), feed(azure, [second, different]), feed(another, [sameAuthor])])
  sync()
  assert.deepEqual(store.rows('run').map(job => job.item), [first.id])
  store.put('config', { ...settings, reviewRules: [ruleFor(first), ruleFor(second), { ...ruleFor(sameAuthor), enabled: false }] })
  sync()
  assert.deepEqual(store.rows('run').map(job => job.item), [first.id, second.id])
  store.put('config', { ...settings, reviewRules: [] })
  sync()
  assert.deepEqual(store.rows('run').map(job => job.state), ['superseded', 'superseded'])
  store.put('config', settings)
  sync()
  assert.deepEqual(store.rows('run').map(job => job.state), ['queued', 'superseded'])
})

test('opting out keeps completed reviews, approval state, unanswered questions and manual work', context => {
  const store = testStore(context)
  const repo = project()
  const pr = review(repo, { myApproval: 'pending' })
  const waiting = review(repo, { id: 'waiting', state: 'waiting', question: 'Keep this?' })
  const manual = review(repo, { id: 'manual' })
  const previous = review(repo, { id: 'previous', state: 'ignored', findings: [], myApproval: 'pending' })
  store.put('item', { ...pr, state: 'done', reviewed: reviewToken(pr), findings: [], summary: 'Clean' })
  store.put('item', { ...previous, reviewed: reviewToken(previous) })
  store.put('item', waiting)
  store.put('item', manual)
  store.enqueue(manual, 'review', 'once', '', false)
  const sync = () => reconcile(store, [feed(repo, [pr, waiting, manual, previous])])
  sync()
  for (const item of [pr, previous]) {
    const saved = store.get('item', item.id)!
    assert.ok(noFindings(saved))
    assert.ok(needsApproval(saved))
  }
  assert.equal(store.get('item', waiting.id)?.state, 'waiting')
  assert.equal(store.get('item', manual.id)?.state, 'queued')
  assert.equal(store.queued()?.automatic, false)
  store.put('config', { ...store.settings, reviewRules: [ruleFor(pr)] })
  sync()
  assert.equal(store.rows('run').length, 1)
  store.put('config', { ...store.settings, reviewRules: [] })
  reconcile(store, [feed(repo, [{ ...pr, head: 'c'.repeat(40) }])])
  assert.equal(needsApproval(store.get('item', pr.id)!), false)
  assert.equal(store.queued(), undefined)
})

test('PR eligibility, metadata updates, redelivery and supersession by a new SHA', context => {
  const store = testStore(context)
  const repo = project()
  const pr = review(repo)
  const sync = (details = {}) => reconcile(store, [feed(repo, [{ ...pr, ...details }])])
  sync({ draft: true })
  assert.equal(store.rows('run').length, 0)
  store.put('config', { ...store.settings, reviewRules: [{ ...ruleFor(pr), author: 'github:other' }] })
  sync()
  assert.match(store.get('item', pr.id)!.note, /未开启/)
  store.put('config', { ...store.settings, reviewRules: [ruleFor(pr)] })
  sync()
  sync({ title: 'New title', updated: 500 })
  sync({ base: 'a1'.repeat(20) })
  assert.equal(store.rows('run').length, 1)
  sync({ head: 'c'.repeat(40) })
  assert.deepEqual(store.rows('run').map(job => job.state), ['superseded', 'queued'])
  reconcile(store, [feed(repo)])
  assert.equal(store.get('item', pr.id)?.closed, true)
  assert.equal(store.rows('run')[1].state, 'superseded')
})

test('retargeting and force-pushing back to an earlier SHA each enqueue exactly one new round', context => {
  const store = testStore(context)
  const repo = project({ platform: 'azure', slug: 'org/team/service' })
  const pr = review(repo, { authorId: 'review-author', myApproval: 'pending' })
  store.put('config', { ...store.settings, reviewRules: [ruleFor(pr)] })
  for (const [index, version] of [pr, { ...pr, head: 'c'.repeat(40) }, pr, { ...pr, target: 'release' }].entries()) {
    const sync = () => reconcile(store, [feed(repo, [version])])
    sync(); sync()
    const queued = store.queued()!
    const current = store.get('item', pr.id)!
    assert.equal(current.state, 'queued')
    assert.equal(queued.head, version.head)
    assert.equal(queued.automatic, true)
    assert.equal(needsApproval(current), false)
    assert.equal(current.reviewed, undefined)
    assert.equal(current.findings, undefined)
    store.put('run', { ...queued, state: 'done' })
    store.put('item', { ...current, state: 'done', reviewed: reviewToken(version), findings: [] })
    sync()
    assert.ok(needsApproval(store.get('item', pr.id)!))
    assert.equal(store.rows('run').length, index + 1)
  }
})

test('own PR never self-reviews and validates only incoming active comments', context => {
  const store = testStore(context)
  const repo = project()
  const comment = { id: '42', thread: 'root', author: 'Taylor', location: 'file.ts:2', body: 'explain this', incoming: true, resolved: false, updated: 1 }
  const pr = review(repo, { kind: 'mine', comments: [{ ...comment, incoming: false }, { ...comment, id: '43', resolved: true }] })
  reconcile(store, [feed(repo, [pr])])
  assert.equal(store.rows('run').length, 0)
  pr.comments = [comment]
  reconcile(store, [feed(repo, [pr])])
  reconcile(store, [feed(repo, [pr])])
  assert.deepEqual(store.rows('run').map(job => job.kind), ['validate'])
  const current = store.get('item', pr.id)!
  store.put('item', { ...current, state: 'done', comments: [{ ...comment, decision: 'reply', reason: 'Already covered' }] })
  reconcile(store, [feed(repo, [{ ...pr, head: 'c'.repeat(40) }])])
  assert.equal(store.rows('run').length, 1)
  reconcile(store, [feed(repo, [{ ...pr, comments: [{ ...comment, body: 'new question', updated: 3 }] }])])
  assert.equal(store.rows('run').length, 2)
})

test('auto repair does not infinitely republish changes after a repeated CI failure', context => {
  const store = testStore(context)
  const repo = project({ mode: 'publish', test: 'node' })
  const pr = review(repo, { kind: 'mine', checks: [{ name: 'tests', status: 'failed' }] })
  store.put('item', { ...pr, state: 'done', fixToken: pr.head })
  reconcile(store, [feed(repo, [pr])])
  reconcile(store, [feed(repo, [pr])])
  assert.equal(store.rows('run').length, 0)
  assert.equal(store.get('item', pr.id)?.state, 'waiting')
  assert.equal(store.messages(pr.session).length, 1)
  reconcile(store, [feed(repo, [{ ...pr, head: 'e'.repeat(40) }])])
  assert.equal(store.queued()?.kind, 'edit')
})

test('ADO route must be unambiguous; remembering an area routes later work without rebinding active work', context => {
  const store = testStore(context)
  const source = project({ id: 'ado', platform: 'azure', slug: 'org/team/app', remoteId: 'ado-id' })
  const repo = project({ mode: 'edit' })
  const task = { ...initialize('ado:42', source, 'task', 42), project: '', area: 'org/team/UI' }
  reconcile(store, [feed(source, [], [task]), feed(repo)])
  assert.equal(store.get('item', task.id)?.state, 'waiting')
  assert.equal(store.rows('run').length, 0)
  assert.throws(() => assign(store, task.id, source.id, false), /本地修改/)
  assign(store, task.id, repo.id, true)
  assert.equal(store.settings.routes['org/team/UI'], repo.id)
  assert.throws(() => assign(store, task.id, repo.id, true), /不再等待/)
  const another = { ...task, id: 'ado:43', session: 'ado:43', number: 43 }
  reconcile(store, [feed(source, [], [task, another])])
  assert.equal(store.get('item', another.id)?.project, repo.id)
  assert.equal(store.rows('run').length, 2)
  store.put('config', { ...store.settings, routes: { [task.area]: source.id } })
  reconcile(store, [feed(source, [], [task, another])])
  assert.equal(store.get('item', task.id)?.project, repo.id)
  assert.equal(store.rows('run').length, 2)
})

test('existing PR or linked branch wins over Area Path; Issue and PR share a session', context => {
  const store = testStore(context)
  const repo = project({ platform: 'azure', slug: 'org/team/app', remoteId: 'xyz', mode: 'edit' })
  const pr = review(repo, { kind: 'mine' })
  const task = { ...initialize('ado:5', repo, 'task', 5), project: '', linkedRepo: 'XYZ', linkedNumber: pr.number }
  const branchTask = { ...initialize('ado:6', repo, 'task', 6), project: '', linkedRepo: 'xyz', linkedBranch: 'feature/6' }
  reconcile(store, [feed(repo, [pr], [task, branchTask])])
  assert.equal(store.get('item', task.id)?.session, pr.session)
  assert.equal(store.get('item', task.id)?.linked, pr.id)
  assert.equal(store.get('item', branchTask.id)?.matchedBy, '关联分支')
  assert.deepEqual(store.rows('run').map(job => job.item), [branchTask.id])
  const gh = project({ id: 'github' })
  const mine = review(gh, { kind: 'mine' })
  const issue = { ...initialize('github:issue:3', gh, 'issue', 3), linked: mine.id }
  reconcile(store, [feed(gh, [mine], [issue])])
  assert.equal(store.get('item', issue.id)?.session, mine.session)
  assert.equal(store.get('item', mine.id)?.linked, issue.id)
})

test('SQLite recovers sessions and stops uncertain interrupted writes instead of replaying them', context => {
  const home = join(directory(context), 'db')
  const store = new Store(home)
  const pr = review(project())
  store.put('item', pr)
  store.enqueue(pr, 'review', 'test')
  const job = store.rows('run')[0]
  store.put('run', { ...job, state: 'running' })
  store.message(pr.session, 'user', 'Please confirm empty input')
  store.rememberThread(pr.session, pr.project, false, 'read-only')
  store.rememberThread(pr.session, pr.project, true, 'can-write')
  store.rememberThread(pr.session, pr.project, false, 'next-read')
  assert.throws(() => store.transaction(() => { store.remove('item', pr.id); throw new Error('abort') }))
  store.close()
  const next = new Store(home)
  next.recover()
  assert.equal(next.get('item', pr.id)?.state, 'failed')
  assert.equal(next.get('run', job.id)?.state, 'failed')
  assert.equal(next.threadFor(pr.session, pr.project, false), 'next-read')
  assert.equal(next.threadFor(pr.session, pr.project, true), 'can-write')
  assert.equal(next.threadFor(pr.session, 'other-project', true), undefined)
  assert.equal(next.messages(pr.session).length, 2)
  assert.deepEqual(next.search('empty input'), [pr.session])
  next.close()
})

test('writeback idempotency and uncertain-result lock survive repeated calls', async context => {
  const store = testStore(context)
  let calls = 0
  const publish = async () => { calls++; return 'success' }
  await once(store, 'done', publish)
  assert.equal(await once(store, 'done', publish), 'success')
  await assert.rejects(once(store, 'ambiguous', async () => { throw new Error('network interrupted') }))
  await assert.rejects(once(store, 'ambiguous', publish), /避免重复/)
  assert.equal(calls, 1)
})

test('only explicit publish projects with tests and non-protected matching branches can push', () => {
  const repo = project({ mode: 'publish', test: 'node' })
  const pr = review(repo, { kind: 'mine' })
  assert.equal(allowedBranch(repo, pr, pr.source), true)
  assert.equal(allowedBranch(repo, { ...pr, source: 'main' }, 'main'), false)
  assert.equal(allowedBranch(repo, { ...pr, fork: true }, pr.source), false)
  assert.equal(allowedBranch(repo, { ...pr, kind: 'review' }, pr.source), false)
  assert.equal(allowedBranch({ ...repo, test: 'none' }, pr, pr.source), false)
  assert.equal(allowedBranch({ ...repo, mode: 'edit' }, pr, pr.source), false)
})
