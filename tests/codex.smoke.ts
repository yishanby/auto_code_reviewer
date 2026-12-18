import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../server/store'
import { Service } from '../server/service'
import { localCodex } from '../server/codex'
import { git, localReview, verifyChanges } from '../server/git'
import { sampleSource } from '../server/sample'
import { reconcile } from '../server/reconcile'
import { directory, feed, project, review } from './support'

test('real local Codex: link a separate development conversation and continue in its original clean checkout', { timeout: 300000 }, async context => {
  const home: string = directory(context, async () => { await service.stop(); store.close() })
  const store = new Store(join(home, 'data'))
  store.put('config', { ...store.settings, root: join(home, 'worktrees') })
  const assistant = localCodex(store.home)
  const service: Service = new Service(store, () => { throw new Error('Unexpected remote API') }, assistant)
  const path = await sampleSource(store.home)
  const repo = project({ slug: 'example/reviewflow-invitation-fixture' })
  const comparison = await localReview({ ...repo, path, platform: 'local' })
  const branch = (await git(path, ['branch', '--show-current'])).trim()
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const item = review(repo, { kind: 'mine', source: branch, head: comparison.head, base: comparison.base })
  const phrase = `Bird-${randomUUID().slice(0, 8)}`
  let thread = ''
  await assistant({
    item, cwd: path, kind: 'chat', writable: false, instruction: `本次邀请流程的内部设计代号是 ${phrase}。请记住，回复“已记住”即可，不需要执行命令。`,
    patch: '', comments: [], history: [], signal: new AbortController().signal, onStage() {}, onThread(id) { thread = id },
  })
  assert.ok(thread)
  reconcile(store, [feed(repo, [item])])
  await service.conversations.bind({ item: item.id, head: item.head, thread })
  service.submit({ item: item.id, nonce: randomUUID(), text: '只回复此前约定的邀请流程内部设计代号，不运行任何命令。', intent: 'ask' })
  await service.worker.idle()
  const saved = store.get('item', item.id)!
  assert.equal(saved.state, 'done', saved.note)
  assert.equal(store.rows('run')[0].thread, thread)
  assert.ok(saved.summary?.includes(phrase), 'Original Codex conversation was not restored')
  assert.equal(store.rows('tree').length, 0)
  assert.equal(await git(path, ['status', '--porcelain']), '')
})

test('real local Codex: review, resume, validate feedback, edit and verify an isolated fixture', { timeout: 600000 }, async context => {
  const home: string = directory(context, async () => { await service.stop(); store.close() })
  const store: Store = new Store(join(home, 'data'))
  store.put('config', { ...store.settings, root: join(home, 'worktrees'), autoReviewLocal: true })
  const service: Service = new Service(store)
  const path = await sampleSource(store.home)
  const repo = project({ platform: 'local', path, slug: 'team-invites' })
  const work = await localReview(repo)
  reconcile(store, [feed(repo, [work])])
  service.worker.pump()
  await service.worker.idle()
  const response = store.get('item', work.id)!
  assert.equal(response.state, 'done', response.note)
  assert.ok(response.findings?.some(finding => finding.file.endsWith('invite.mjs')), response.summary)
  const thread = store.get('session', work.session)!.thread
  assert.ok(thread)
  service.submit({ item: work.id, nonce: randomUUID(), text: '一句话概括这次评审的首要结论，不需要执行命令。', intent: 'ask' })
  await service.worker.idle()
  assert.equal(store.get('session', work.session)?.thread, thread)
  assert.equal(store.rows('run').at(-1)?.state, 'done')
  const editable = { ...repo, mode: 'edit' as const, test: 'node' as const }
  const comment = { thread: '5', author: 'Lee', incoming: true, updated: 10, location: 'invite.mjs:2', resolved: false }
  const own = { ...work, id: 'own-test', session: 'own-test', kind: 'mine' as const, comments: [
    { ...comment, id: 'fix-1', body: 'Please restore unique invitations after lowercasing and trimming. Each normalized email must be sent once and sendInvitation must receive only one argument. Keep and pass the existing test.' },
    { ...comment, id: 'reply-1', body: 'The input emails are never trimmed. Please trim the addresses before using them. Is there already such a step?' },
  ] }
  reconcile(store, [feed(editable, [own])])
  service.worker.pump()
  await service.worker.idle()
  const resolved = store.get('item', own.id)!
  assert.equal(resolved.state, 'local', `${resolved.note} ${resolved.summary}`)
  assert.equal(resolved.comments[0].applied, true)
  assert.ok(['ignore', 'reply'].includes(resolved.comments[1].decision || ''))
  assert.equal(resolved.comments[1].published, undefined)
  const tree = store.rows('tree').find(entry => entry.item === own.id)!
  assert.ok(tree?.changed)
  await verifyChanges(tree, editable, new AbortController().signal)
  assert.equal(await git(path, ['status', '--porcelain']), '')
  assert.equal(store.rows('publication').length, 0)
})
