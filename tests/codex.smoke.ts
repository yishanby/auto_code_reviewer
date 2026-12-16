import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store } from '../server/store'
import { Service } from '../server/service'
import { git, localReview, verifyChanges } from '../server/git'
import { sampleSource } from '../server/sample'
import { reconcile } from '../server/reconcile'
import { directory, feed, project } from './support'

test('real local Codex: review, resume, validate feedback, edit and verify an isolated fixture', { timeout: 600000 }, async context => {
  const home: string = directory(context, async () => { await service.stop(); store.close() })
  const store: Store = new Store(join(home, 'data'))
  store.put('config', { ...store.settings, root: join(home, 'worktrees') })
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
