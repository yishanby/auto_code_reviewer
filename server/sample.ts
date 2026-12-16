import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { git } from './git'
import { privateDirectory } from './system'

const original = `export function inviteMembers(emails, sendInvitation) {
  const recipients = new Set(emails.map(email => email.trim().toLowerCase()))
  for (const email of recipients) sendInvitation(email)
  return recipients.size
}
`

const updated = `export function inviteMembers(emails, sendInvitation) {
  const recipients = emails.map(email => email.trim().toLowerCase())
  recipients.forEach(sendInvitation)
  return recipients.length
}
`

const test = `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inviteMembers } from './invite.mjs'

test('only invite each email address once, ignoring case and spaces', () => {
  const sent = []
  const count = inviteMembers(['Sam@example.org', ' sam@EXAMPLE.org '], email => sent.push(email))
  assert.equal(count, 1)
  assert.deepEqual(sent, ['sam@example.org'])
})
`

export async function sampleSource(home: string) {
  const path = join(home, 'sample', 'team-invites')
  if (existsSync(join(path, '.git'))) return path
  privateDirectory(path)
  await git(path, ['init', '--quiet'])
  const blob = async (source: string) => (await git(path, ['hash-object', '-w', '--stdin'], { input: source })).trim()
  const tests = await blob(test)
  let parent = ''
  for (const source of [original, updated]) {
    const input = `100644 blob ${await blob(source)}\tinvite.mjs\n100644 blob ${tests}\tinvite.test.mjs\n`
    const tree = (await git(path, ['mktree'], { input })).trim()
    const identity = ['-c', 'user.name=ReviewFlow Sample', '-c', 'user.email=sample@example.invalid']
    parent = (await git(path, [...identity, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', parent ? 'refactor invitation handling' : 'initial invitation workflow'])).trim()
  }
  await git(path, ['update-ref', 'HEAD', parent])
  await git(path, ['read-tree', '-u', '--reset', 'HEAD'])
  return path
}
