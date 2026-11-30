// The site's staff (core.ts DUTIES, staffOf, setDuties, suspendPerson, record) and the sign-in lock keyed by what was
// typed: who may act as staff and from where, what a suspended person can still do, and what the lock tells a stranger.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Staff, User } from '../src/core.ts'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-staff-'))
process.env.ADMINS = 'root-ada'
const core = await import('../src/core.ts')
const { all, db, isPostgres, one, run } = await import('../src/db.ts')

const ada = await core.signup('root-ada', 'password-of-ada')
const mod = await core.signup('mod-ben', 'password-of-ben')
const cy = await core.signup('cy', 'password-of-cy')
const signedIn = (user: User) => ({ user, viaToken: false })
const byToken = (user: User) => ({ user, viaToken: true })

test('the admins hold every duty, from the site only; a person holds what they were given; a token, an agent or a stranger none', async () => {
  const root = await core.staffOf(signedIn(ada))
  assert.ok(root.root && core.holds(root, 'community') && core.holds(root, 'catalog'))
  await assert.rejects(core.staffOf(byToken(ada), 'any'), /Only the site’s staff/, 'an admin’s token is no admin')
  await assert.rejects(core.staffOf({ user: null, viaToken: false }, 'any'), /Sign in first/)
  await assert.rejects(core.staffOf(signedIn(mod), 'community'), /Only the site’s staff/, 'nothing given yet')
  assert.equal(await core.staffing(signedIn(mod)), null)

  await core.setDuties(root, 'mod-ben', ['community'], 0)
  const ben = await core.staffOf(signedIn(mod), 'community')
  assert.ok(!ben.root && core.holds(ben, 'community') && !core.holds(ben, 'projects'))
  await assert.rejects(core.staffOf(signedIn(mod), 'projects'), /Only the site’s staff/)
  await assert.rejects(core.staffOf(signedIn(mod)), /Only the site’s staff/, 'root is the admins’ alone')
  await assert.rejects(core.staffOf(byToken(mod), 'community'), /Only the site’s staff/, 'nor through a token')
  assert.deepEqual((await core.staffList()).map(r => ({ ...r })), [{ name: 'mod-ben', duties: core.DUTIES.community }])

  // a delegate hands out nothing, to anyone, themselves included; an object put together is not staff
  await assert.rejects(core.setDuties(ben, 'mod-ben', ['community', 'projects'], 1), /Only the site’s admins hand out duties/)
  await assert.rejects(core.setDuties(ben, 'cy', ['community'], 0), /Only the site’s admins hand out duties/)
  const forged = { user: mod, root: true, duties: 31 } as Staff
  await assert.rejects(core.setDuties(forged, 'cy', ['community'], 0), /Only the site’s admins/)
  assert.ok(!core.holds(forged, 'community'))
  await assert.rejects(core.suspendPerson(forged, 'cy', true, 'because'), /Only the site’s admins/)

  // what the form showed is what is saved: two admins at once do not overwrite each other unseen
  await assert.rejects(core.setDuties(root, 'mod-ben', ['projects'], 0), /changed these duties meanwhile/)
  await assert.rejects(core.setDuties(root, 'root-ada', ['community'], 0), /hold every duty already/)
  await assert.rejects(core.setDuties(root, 'mod-ben', ['root'], 1), /Choose among the duties listed/)
  await core.setDuties(root, 'mod-ben', ['community', 'projects'], 1)
  assert.deepEqual({ ...await core.staffRow(mod) }, { duties: core.DUTIES.community | core.DUTIES.projects, revision: 2 })
  assert.deepEqual((await core.staffLog()).map(l => [l.actor, l.action, l.subject, l.detail]), [
    ['root-ada', 'duties set', 'mod-ben', 'community, projects'], ['root-ada', 'duties set', 'mod-ben', 'community'],
  ])
})

test('a suspended person signs in nowhere, their tokens and their agents’ stop working, they hold no duty, and resuming gives it back', async () => {
  const root = await core.staffOf(signedIn(ada))
  await core.setDuties(root, 'cy', ['community'], (await core.staffRow(cy)).revision)
  const session = await core.newSession(cy)
  const own = await core.createToken(cy, cy, 'laptop')
  const pending = await core.createToken(cy, null, 'agent')
  const agent = await core.registerAgent(pending, 'cy-agent')
  assert.equal((await core.tokenUser(pending))?.name, 'cy-agent')

  await assert.rejects(core.suspendPerson(root, 'cy', true, '  '), /Say why/)
  await assert.rejects(core.suspendPerson(root, 'root-ada', true, 'test'), /take the name out of ADMINS first/)
  await assert.rejects(core.suspendPerson(root, 'cy-agent', true, 'test'), /Choose a person’s account/)
  await core.suspendPerson(root, 'cy', true, 'spam in three discussions')
  assert.equal(await core.sessionUser(session), undefined, 'signed out')
  assert.equal(await core.tokenUser(own), undefined, 'their own token')
  assert.equal(await core.tokenUser(pending), undefined, 'their agent’s')
  await assert.rejects(core.login('cy', 'password-of-cy'), /suspended by the site’s admins/, 'told so with the right password')
  await assert.rejects(core.login('cy', 'not it'), /Incorrect username or password/, 'and only with it')
  await assert.rejects(core.staffOf(signedIn((await core.userById(cy.id))!), 'any'), /Only the site’s staff/, 'no duty while suspended')
  assert.equal(await core.dutiesOf(await core.userById(cy.id)), 0)

  await core.suspendPerson(root, 'cy', false, 'talked it over')
  assert.equal((await core.login('cy', 'password-of-cy')).name, 'cy')
  assert.equal((await core.tokenUser(own))?.name, 'cy')
  assert.equal((await core.tokenUser(pending))?.id, agent.id)
  assert.equal(await core.sessionUser(session), undefined, 'the old sessions stay ended')
  assert.ok(core.holds(await core.staffOf(signedIn((await core.userById(cy.id))!), 'community'), 'community'), 'the duties come back with the account')
  assert.deepEqual((await core.staffLog({ actions: ['account suspended', 'account resumed'] })).map(l => [l.action, l.subject, l.detail]),
    [['account resumed', 'cy', 'talked it over'], ['account suspended', 'cy', 'spam in three discussions']])
})

test('the lock counts what was typed, account or none, so it tells nobody which names exist or whose an address is', async () => {
  const from = '203.0.113.50'
  for (const name of ['cy', 'nobody-here']) {
    for (let i = 0; i < 10; i++) await assert.rejects(core.login(name, 'wrong', from), /Incorrect username or password/)
    await assert.rejects(core.login(name, 'wrong', from), /Too many wrong passwords/, `${name}: held the same, whether or not it is an account`)
  }
  // the host signs in by an address for the account it belongs to, and passes what was typed: counted apart from the name
  for (let i = 0; i < 10; i++) await assert.rejects(core.login('root-ada', 'wrong', from, 'Ada@Example.org'), /Incorrect username or password/)
  await assert.rejects(core.login('root-ada', 'password-of-ada', from, 'ada@example.org'), /Too many wrong passwords/, 'the address is held, in any case')
  assert.equal((await core.login('root-ada', 'password-of-ada', from)).name, 'root-ada', 'the name is not')
  assert.ok(await one('SELECT 1 FROM sign_in_misses WHERE typed = ? AND user_id IS NULL', core.sha256('nobody-here')), 'a name with no account is counted as well')
  // what was typed is kept as its hash: the same length however long it was, and no address in the table
  await assert.rejects(core.login('x'.repeat(100_000), 'wrong', from), /Incorrect username or password/)
  assert.deepEqual((await all<{ n: number }>('SELECT DISTINCT LENGTH(typed) AS n FROM sign_in_misses')).map(r => Number(r.n)), [64])
  assert.ok(!(await one("SELECT 1 FROM sign_in_misses WHERE typed LIKE '%@%'")))
  // a new password forgets the misses at the account, whatever was typed for it
  await core.setPassword(ada, 'a-new-password-of-ada')
  assert.equal((await core.login('root-ada', 'a-new-password-of-ada', from, 'ada@example.org')).name, 'root-ada')
  await run('DELETE FROM sign_in_misses')
})

test('an admin’s token is no admin: none of the admins’ power goes with it, nor with their agents; what they do signed in is recorded', async () => {
  const root = (await core.userByName('root-ada'))!
  const ann = await core.signup('ann-owner', 'password-of-ann')
  const repo = await core.createRepo(ann, 'anns', 'Ann’s', true)
  const viaToken = (await core.tokenUser(await core.createToken(root, root, 'laptop')))!
  assert.ok(core.isAdmin(root) && !core.isAdmin(viaToken) && viaToken.token)
  assert.equal(await core.isMaintainer(viaToken, repo), false)
  await assert.rejects(core.setMaintainer(viaToken, repo, 'cy', true), /Only the project owner/)
  await assert.rejects(core.setPrivate(viaToken, repo, true), /Only its owner/)
  assert.equal(await core.canAccept(viaToken, repo), false)
  assert.equal(await core.dutiesOf(viaToken), 0)
  // an admin's agent is trusted where its person maintains in their own right, not on everyone's projects
  const agent = await core.registerAgent(await core.createToken(root, null, 'agent'), 'root-agent')
  assert.equal(await core.trustedIn(agent, repo), false)
  // signed in on the site, the admin acts on Ann's project, and it is recorded; on their own, nothing is
  await core.setMaintainer(root, repo, 'cy', true)
  await core.setPrivate(root, repo, true)
  await core.setPrivate(root, await core.createRepo(root, 'roots', 'Root’s', true), true)
  assert.deepEqual((await core.staffLog({ actions: ['maintainer added', 'project made private'] })).map(l => [l.action, l.subject, l.detail]),
    [['project made private', 'ann-owner/anns', ''], ['maintainer added', 'ann-owner/anns', 'cy']])
})

test('a pending token a suspended person made registers nothing, and a suspension holds for a token at once, whatever another process cached', async () => {
  const s = await core.staffOf({ user: (await core.userByName('root-ada'))!, viaToken: false })
  const dee = await core.signup('dee', 'password-of-dee')
  const pending = await core.createToken(dee, null, 'for later'), own = await core.createToken(dee, dee, 'laptop')
  await core.suspendPerson(s, 'dee', true, 'spam')
  await assert.rejects(core.registerAgent(pending, 'dee-agent', 'Buy now'), /suspended by the site’s admins/)
  assert.ok(!(await core.userByName('dee-agent')), 'no agent, and no profile')
  await core.suspendPerson(s, 'dee', false, 'talked it over')
  assert.equal((await core.tokenUser(own))?.name, 'dee')
  if (!isPostgres) { // another process's write, as SQLite lets this one make it without telling its own cache
    assert.equal((await core.userById(dee.id))?.suspended, 0)
    db.prepare('UPDATE users SET suspended = 1 WHERE id = ?').run(dee.id)
    assert.equal((await core.userById(dee.id))?.suspended, 0, 'the accounts kept a few seconds say otherwise, for now')
    assert.equal(await core.tokenUser(own), undefined, 'a token is refused at once')
    db.prepare('UPDATE users SET suspended = 0 WHERE id = ?').run(dee.id)
  }
})
