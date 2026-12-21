import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { canEdit, currentReview, needsApproval, noFindings, reviewToken, type WorkItem } from '../shared/model'
import { ManualApprovals } from '../server/approvals'
import type { Transport } from '../server/providers/api'
import { project, review, testStore } from './support'

function sample(context: TestContext, azure = false) {
  const store = testStore(context)
  const repo = project({ mode: 'comment', viewer: azure ? 'reviewer-id' : 'reviewer', ...(azure ? { platform: 'azure', slug: 'org/team/service' } : {}) })
  const item = review(repo, { state: 'done', approvals: ['other'], myApproval: 'pending', findings: [], lastJob: 'review-1' })
  item.reviewed = reviewToken(item)
  store.put('project', repo)
  store.put('item', item)
  const input = { item: item.id, head: item.head }
  const tracker = { head: item.head, actor: repo.viewer!, approved: false, author: 'other', draft: false, writes: [] as { path: string; body: unknown; method?: string }[] }
  const mock: Transport = async (path, body, method) => {
    if (body !== undefined) {
      tracker.writes.push({ path, body, method })
      tracker.approved = true
      return azure ? { id: tracker.actor, vote: 10 } : { state: 'APPROVED', commit_id: tracker.head, user: { login: tracker.actor } }
    }
    if (azure) {
      if (path.includes('connectionData')) return { authenticatedUser: { id: tracker.actor, displayName: 'Reviewer' } }
      return { status: 'active', isDraft: tracker.draft, targetRefName: 'refs/heads/main', createdBy: { id: tracker.author }, lastMergeSourceCommit: { commitId: tracker.head },
        reviewers: [{ id: 'other', vote: 10 }, { id: tracker.actor, vote: tracker.approved ? 10 : 0 }] }
    }
    if (path === '/user') return { login: tracker.actor, type: 'User' }
    if (path.includes('/reviews?')) return [{ user: { login: tracker.approved ? tracker.actor : 'other' }, state: 'APPROVED', commit_id: tracker.head }]
    return { state: 'open', draft: tracker.draft, user: { login: tracker.author }, head: { sha: tracker.head }, base: { ref: 'main' } }
  }
  return { store, repo, item, input, tracker, manual: new ManualApprovals(store, () => mock) }
}

test('No findings is a completed review result, not approval, and another reviewer cannot satisfy my vote', context => {
  const { item } = sample(context)
  assert.equal(noFindings(item), true)
  assert.equal(needsApproval(item), true)
  assert.equal(canEdit('comment'), false)
  assert.equal(needsApproval({ ...item, myApproval: 'previous' }), true)
  assert.equal(needsApproval({ ...item, myApproval: 'approved' }), false)
  assert.equal(noFindings({ ...item, myApproval: 'approved' }), true)
  assert.equal(needsApproval({ ...item, platform: 'local' }), false)
  assert.equal(needsApproval({ ...item, myApproval: 'unknown' }), false)
  assert.equal(needsApproval({ ...item, myApproval: undefined }), false)
  for (const patch of [{ findings: undefined }, { state: 'running' }, { state: 'failed' }, { kind: 'mine' }, { closed: true }, { draft: true }, { head: '3'.repeat(40) }] as Partial<WorkItem>[]) {
    assert.equal(currentReview({ ...item, ...patch }), false)
    assert.equal(needsApproval({ ...item, ...patch }), false)
    assert.equal(noFindings({ ...item, ...patch }), false)
  }
  const findings = [{ file: 'invite.ts', priority: 'P2' as const, line: 4, text: 'duplicate' }]
  assert.equal(noFindings({ ...item, findings }), false)
  assert.equal(needsApproval({ ...item, findings }), false)
})

for (const azure of [false, true]) {
  const platform = azure ? 'Azure DevOps' : 'GitHub'
  test(`${platform}: review permissions are independent of maintenance and rechecked after preview`, async context => {
    const { manual, input, tracker, store, item, repo } = sample(context, azure)
    store.put('project', { ...repo, mode: 'publish', reviewMode: 'review' })
    await assert.rejects(manual.prepare(input), /未授权/)
    const reviewOnly = { ...repo, mode: 'review', reviewMode: 'comment', manageEnabled: false } as const
    store.put('project', reviewOnly)
    const preview = await manual.prepare({ ...input, batchJob: item.lastJob })
    store.put('project', { ...repo, reviewEnabled: false })
    await assert.rejects(manual.confirm({ ...input, ticket: preview.ticket }), /未授权/)
    assert.equal(tracker.writes.length, 0)
  })

  test(`${platform}: batch preview never votes; a stale selection cannot block or approve another item`, async context => {
    const { manual, input, tracker, store, item } = sample(context, azure)
    const second = { ...item, id: 'second', number: 20, session: 'second', lastJob: 'review-2' }
    store.put('item', second)
    const firstTicket = await manual.prepare({ ...input, batchJob: item.lastJob })
    const secondTicket = await manual.prepare({ item: second.id, head: second.head, batchJob: second.lastJob })
    assert.equal(tracker.writes.length, 0)
    store.put('item', { ...item, lastJob: 'new-round' })
    await assert.rejects(manual.confirm({ ...input, ticket: firstTicket.ticket }), /轮次/)
    assert.equal(tracker.writes.length, 0)
    const confirmation = { item: second.id, head: second.head, ticket: secondTicket.ticket }
    await manual.confirm(confirmation)
    assert.equal(tracker.writes.length, 1)
    assert.match(tracker.writes[0].path, /\/20\//)
    assert.equal(store.get('item', item.id)?.myApproval, 'pending')
    assert.equal(store.get('item', second.id)?.myApproval, 'approved')
    await assert.rejects(manual.confirm(confirmation), /确认已失效/)
    assert.equal(tracker.writes.length, 1)
  })

  test(`${platform}: batch approval revalidates clean findings, scope, draft status and expiration`, async context => {
    const { manual, input, tracker, store, item } = sample(context, azure)
    let now = Date.now()
    context.mock.method(Date, 'now', () => now)
    const prepare = () => manual.prepare({ ...input, batchJob: item.lastJob })
    const clean = await prepare()
    store.put('item', { ...item, findings: [{ file: 'test.ts', line: 1, priority: 'P1', text: 'Broken' }] })
    await assert.rejects(prepare(), /无发现/)
    await assert.rejects(manual.confirm({ ...input, ticket: clean.ticket }), /无发现/)
    store.put('item', item)
    const draft = await prepare()
    tracker.draft = true
    await assert.rejects(manual.confirm({ ...input, ticket: draft.ticket }), /未确认已发布/)
    tracker.draft = false
    const expires = await prepare()
    now = expires.expires
    await assert.rejects(manual.confirm({ ...input, ticket: expires.ticket }), /确认已失效/)
    const scope = await prepare()
    store.put('config', { ...store.settings, onlyAutoReviews: true, reviewRules: [] })
    await assert.rejects(manual.confirm({ ...input, ticket: scope.ticket }), /范围/)
    assert.equal(tracker.writes.length, 0)
  })

  test(`${platform}: preview performs zero writes, explicit one-use confirmation submits exactly one personal approval`, async context => {
    const { manual, input, tracker, store, item } = sample(context, azure)
    await assert.rejects(manual.confirm({ ...input, ticket: randomUUID() }), /确认已失效/)
    const pending = await manual.prepare(input)
    assert.equal(tracker.writes.length, 0)
    assert.equal(needsApproval(store.get('item', item.id)!), true)
    await manual.confirm({ ...input, ticket: pending.ticket })
    assert.equal(tracker.writes.length, 1)
    const sent = tracker.writes[0]
    if (azure) {
      assert.equal(sent.method, 'PUT')
      assert.match(sent.path, /reviewers\/reviewer-id\?api-version=7.1$/)
      assert.deepEqual(sent.body, { vote: 10 })
    } else {
      assert.match(sent.path, /pulls\/19\/reviews$/)
      assert.deepEqual(sent.body, { event: 'APPROVE', commit_id: item.head })
    }
    const latest = store.get('item', item.id)!
    assert.equal(latest.myApproval, 'approved')
    assert.equal(needsApproval(latest), false)
    assert.equal(noFindings(latest), true)
    await assert.rejects(manual.confirm({ ...input, ticket: pending.ticket }), /确认已失效/)
    assert.equal(tracker.writes.length, 1)
  })

  test(`${platform}: new commit, changed reviewer or changed review round invalidates confirmation`, async context => {
    const { manual, input, tracker, store, item, repo } = sample(context, azure)
    const first = await manual.prepare(input)
    tracker.head = 'c'.repeat(40)
    await assert.rejects(manual.confirm({ ...input, ticket: first.ticket }), /已停止批准/)
    tracker.head = item.head
    const second = await manual.prepare(input)
    tracker.actor = 'a-different-reviewer'
    await assert.rejects(manual.confirm({ ...input, ticket: second.ticket }), /已停止批准/)
    tracker.actor = repo.viewer!
    const third = await manual.prepare(input)
    store.put('item', { ...item, lastJob: 'different-review' })
    await assert.rejects(manual.confirm({ ...input, ticket: third.ticket }), /重新确认/)
    assert.equal(tracker.writes.length, 0)
  })

  test(`${platform}: self-approval, read-only mode and already approved PRs never submit a vote`, async context => {
    const { manual, input, tracker, store, item, repo } = sample(context, azure)
    tracker.author = tracker.actor
    await assert.rejects(manual.prepare(input), /不能批准自己/)
    tracker.author = 'someone-else'
    store.put('project', { ...repo, mode: 'review' })
    await assert.rejects(manual.prepare(input), /未授权/)
    store.put('project', repo)
    tracker.approved = true
    await assert.rejects(manual.prepare(input), /未重复/)
    assert.equal(store.get('item', item.id)?.myApproval, 'approved')
    assert.equal(tracker.writes.length, 0)
  })
}
