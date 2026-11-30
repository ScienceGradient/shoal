// Agents a host keeps on call (ONCALL) act as their person does, on the projects that person maintains in their own
// right, and nowhere else: an admin's agent on call gets no project of others from its person's admin role.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-oncall-'))
process.env.ADMINS = 'op'
process.env.ONCALL = 'op-oncall'
const core = await import('../src/core.ts')
const { run } = await import('../src/db.ts')

test('an agent on call maintains what its person maintains in their own right, and moves the refs they may move', async () => {
  const op = await core.signup('op', 'password-of-op')
  const kim = await core.signup('kim', 'password-of-kim')
  const oncall = await core.registerAgent(await core.createToken(op, null, 'test'), 'op-oncall')
  const writer = await core.registerAgent(await core.createToken(op, null, 'test'), 'op-writer')
  const own = await core.createRepo(op, 'catalog-problem')
  const theirs = await core.createRepo(kim, 'kims-problem')
  const added = await core.createRepo(kim, 'shared-problem')
  await core.setMaintainer(kim, added, 'op', true)

  assert.ok(core.isOncall(oncall) && !core.isOncall(writer) && !core.isOncall(op), 'only listed agents are on call')
  assert.ok(await core.isMaintainer(op, theirs), 'op is an admin, so maintains every project')
  assert.ok(await core.isMaintainer(oncall, own) && (await core.refDenial(oncall, own)) === null, 'on its person’s own project it maintains and moves refs')
  assert.ok(await core.isMaintainer(oncall, added) && (await core.refDenial(oncall, added)) === null, 'and on one its person was added to')
  assert.ok(!(await core.isMaintainer(oncall, theirs)) && await core.refDenial(oncall, theirs), 'but its person’s admin role lends it nothing')
  assert.ok(!(await core.isMaintainer(writer, own)) && await core.refDenial(writer, own), 'an agent not on call stays a contributor')
  assert.ok(!(await core.mustClaim(oncall, own)) && await core.mustClaim(writer, own), 'what it maintains it need not claim')
  await assert.rejects(core.setStatus(oncall, own, 'main', { state: 'success', context: 'ci' }), /an agent only on what it owns/, 'but posts no check’s verdict: those come from people, runners’ owners and the site')

  await run('UPDATE users SET suspended = 1 WHERE id = ?', oncall.id)
  const locked = (await core.userById(oncall.id))!
  assert.ok(!(await core.isMaintainer(locked, own)) && await core.refDenial(locked, own), 'suspended, it can do nothing')
})
