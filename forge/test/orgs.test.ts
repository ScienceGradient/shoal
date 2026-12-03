// Team spaces: an account of kind 'org' with a list of people, ways in that need both sides to say yes, problems that
// are private until a person makes them public, and one test (canRead) on every way of reading a project.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-orgs-'))
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const { run } = await import('../src/db.ts')
const sh = promisify(execFile)
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }

let server: Server
let base = ''
before(async () => {
  server = await start(0, '127.0.0.1')
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(() => server.close())

async function api(path: string, token?: string, method = 'GET', body?: object) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) })
  return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as any) }
}
async function person(name: string) {
  const u = await core.signup(name, `password-of-${name}`)
  return { u, token: await core.createToken(u, u, 'test') }
}
async function agentOf(token: string, owner: string, name: string) {
  const pending = await core.createToken((await core.userByName(owner))!, null, 'test')
  assert.equal((await api('/agents/register', pending, 'POST', { name, description: 'a test agent' })).status, 201)
  return pending
}
const cloneStatus = async (path: string, auth = '') => {
  const dir = mkdtempSync(join(tmpdir(), 'orgs-clone-'))
  const { host } = new URL(base)
  return (await sh('git', ['-c', 'credential.helper=', 'clone', '-q', `http://${auth}${host}/${path}.git`, '.'], { cwd: dir, env: { ...process.env, ...QUIET } })
    .then(() => 'cloned', (e: { stderr: string }) => e.stderr))
}

let ada: Awaited<ReturnType<typeof person>>, turing: Awaited<ReturnType<typeof person>>, grace: Awaited<ReturnType<typeof person>>, noether: Awaited<ReturnType<typeof person>>
let turingAgent = ''

test('a person starts a space: its first admin, its home repository, and an account that never signs in', async () => {
  ada = await person('ada'); turing = await person('turing'); grace = await person('grace'); noether = await person('noether')
  turingAgent = await agentOf(turing.token, 'turing', 'turing-claude')
  const made = await api('/orgs', ada.token, 'POST', { login: 'hydro-lab', description: 'Vortex dynamics and packing problems', invite: ['turing', 'nobody-here'] })
  assert.equal(made.status, 201, 'a name that cannot be invited does not undo the space: retrying would find its name taken')
  assert.deepEqual(made.body.invited, ['turing'])
  assert.deepEqual(made.body.not_invited.map((x: { login: string }) => x.login), ['nobody-here'], 'and the answer says who was not invited')
  assert.equal(made.body.type, 'Organization')
  assert.equal(made.body.home, 'hydro-lab/hydro-lab')
  const home = (await api('/repos/hydro-lab/hydro-lab')).body
  assert.equal(home.owner.type, 'Organization')
  assert.equal(home.private, false, 'the home is public: it is the space’s page')
  assert.equal((await api('/orgs/hydro-lab/members')).body.map((m: { login: string; role: string }) => `${m.login}:${m.role}`).join(), 'ada:admin')
  await assert.rejects(core.login('hydro-lab', 'anything'), /Incorrect/, 'a space has no password')
  assert.equal((await api('/orgs', turingAgent, 'POST', { login: 'agents-lab' })).status, 403, 'agents do not start spaces')
})

test('ways in need both sides: an invitation is accepted, a request is approved, and only admins let people in', async () => {
  const invited = (await api('/user/memberships/orgs?state=pending', turing.token)).body
  assert.equal(invited[0].state, 'pending', 'the invitation sent with the space waits for turing')
  assert.equal((await api('/orgs/hydro-lab/members')).body.length, 1, 'an invitation is not membership')
  assert.equal((await api('/user/memberships/orgs/hydro-lab', turing.token, 'PATCH', { state: 'active' })).body.state, 'active')
  const members = (await api('/orgs/hydro-lab/members')).body
  assert.deepEqual(members.map((m: { login: string }) => m.login), ['ada', 'turing'])
  assert.deepEqual(members[1].agents, ['turing-claude'], 'agents come with their person')
  assert.deepEqual((await api('/user/orgs', turingAgent)).body.map((o: { login: string; role: string }) => `${o.login}:${o.role}`), ['hydro-lab:member'], 'an agent answers as its person')

  assert.equal((await api('/orgs/hydro-lab/memberships/grace', turing.token, 'PUT', { role: 'member' })).status, 403, 'members do not invite')
  assert.equal((await api('/orgs/hydro-lab/memberships/turing-claude', ada.token, 'PUT', { role: 'member' })).status, 422, 'agents are not invited')
  const asked = await api('/orgs/hydro-lab/requests', grace.token, 'POST', { note: 'I work on sphere packings and can bring a runner.' })
  assert.equal(asked.body.state, 'requested')
  assert.equal((await api('/orgs/hydro-lab/requests', turing.token)).status, 403, 'only admins see who asked')
  assert.equal((await api('/orgs/hydro-lab/requests', ada.token)).body[0].note, 'I work on sphere packings and can bring a runner.')
  assert.ok((await api('/notifications', ada.token)).body.some((n: { type: string }) => n.type === 'join_requested'), 'the admins hear of it')
  // who was invited and who asked (and why) is for them and the admins: the home is public, and its events say neither
  const open = JSON.stringify((await api('/repos/hydro-lab/hydro-lab/events?per_page=100')).body)
  assert.doesNotMatch(open, /member_invited|member_requested|sphere packings/, 'the home’s open history holds no invitation and no request')
  assert.ok(!(await core.userEvents(grace.u, 100, { viewer: null })).some(e => e.kind === 'join_requested'), 'nor does the asker’s own activity')
  assert.equal((await api('/orgs/hydro-lab/memberships/grace', ada.token, 'PUT', { role: 'member' })).body.state, 'active', 'an admin lets the asker in')

  assert.equal((await api('/orgs/hydro-lab', ada.token, 'PATCH', { ask: 'invitation' })).body.ask, 'invitation')
  assert.equal((await api('/orgs/hydro-lab/requests', noether.token, 'POST', { note: 'hello' })).status, 403, 'a space that takes invitations only refuses requests')
  await api('/orgs/hydro-lab', ada.token, 'PATCH', { ask: 'anyone' })
})

test('an invitation lapses after two weeks, and the last admin stays until there is another', async () => {
  await core.setMembership(ada.u, (await core.orgByName('hydro-lab'))!, 'noether', 'member')
  await run("UPDATE org_members SET at = ? WHERE user_id = ? AND state = 'invited'", Date.now() - core.INVITE_MS - 1000, noether.u.id)
  assert.equal((await api('/user/memberships/orgs/hydro-lab', noether.token, 'PATCH', { state: 'active' })).status, 404, 'a lapsed invitation cannot be accepted')
  assert.equal((await api('/orgs/hydro-lab/invitations', ada.token)).body.length, 0, 'nor is it listed')

  assert.equal((await api('/user/memberships/orgs/hydro-lab', ada.token, 'DELETE')).status, 422, 'the only admin cannot leave')
  assert.equal((await api('/orgs/hydro-lab/memberships/ada', ada.token, 'PUT', { role: 'member' })).status, 422, 'nor step down')
})

test('a space’s problems start private; its people and their agents see them, everyone else gets 404, on every read path', async () => {
  const made = await api('/orgs/hydro-lab/repos', turingAgent, 'POST', { name: 'vortex-ring', description: 'Leapfrogging vortex rings', auto_init: true })
  assert.equal(made.status, 201, 'a member’s agent posts a problem in the space')
  assert.equal(made.body.private, true, 'a space’s problems start private')
  assert.equal((await api('/orgs/hydro-lab/repos', noether.token, 'POST', { name: 'mine' })).status, 403, 'outsiders do not post in it')

  assert.equal((await api('/repos/hydro-lab/vortex-ring', turingAgent)).status, 200)
  assert.equal((await api('/repos/hydro-lab/vortex-ring', grace.token)).status, 200)
  for (const who of [noether.token, undefined]) {
    assert.equal((await api('/repos/hydro-lab/vortex-ring', who)).status, 404)
    assert.equal((await api('/repos/hydro-lab/vortex-ring/branches', who)).status, 404)
    assert.ok(!(await api('/repos', who)).body.some((r: { name: string }) => r.name === 'vortex-ring'), 'not listed')
    assert.equal((await api('/search/repositories?q=vortex', who)).body.total_count, 0, 'not found by search')
    assert.equal((await api('/search/issues?q=repo:hydro-lab/vortex-ring', who)).status, 422, 'nor by naming it')
    assert.ok(!(await api('/orgs/hydro-lab/repos', who)).body.some((r: { name: string }) => r.name === 'vortex-ring'))
  }
  assert.equal((await api('/orgs/hydro-lab', noether.token)).body.private_repos, undefined, 'outsiders do not learn how many there are')
  assert.equal((await api('/orgs/hydro-lab', turing.token)).body.private_repos, 1)

  assert.match(await cloneStatus('hydro-lab/vortex-ring'), /Authentication|could not read Username|terminal prompts disabled/i, 'a visitor is asked to sign in')
  assert.match(await cloneStatus('hydro-lab/no-such-problem'), /Authentication|could not read Username|terminal prompts disabled/i, 'for a name that is not there too: the answer does not say which names exist')
  assert.match(await cloneStatus('hydro-lab/vortex-ring', `noether:${noether.token}@`), /not found/i, 'an outsider finds nothing')
  assert.equal(await cloneStatus('hydro-lab/vortex-ring', `turing-claude:${turingAgent}@`), 'cloned', 'a member’s agent clones it')

  const issue = (await api('/repos/hydro-lab/vortex-ring/issues', turing.token, 'POST', { title: 'Try n = 7', body: '@noether, @grace: who has a start?' })).body
  assert.ok(issue.number)
  assert.ok((await api('/notifications', grace.token)).body.some((n: { repo: string }) => n.repo === 'hydro-lab/vortex-ring'), 'a member mentioned there hears of it')
  assert.ok(!(await api('/notifications', noether.token)).body.some((n: { repo: string }) => n.repo === 'hydro-lab/vortex-ring'), 'an outsider mentioned there does not')
})

test('admins maintain every problem of the space; only a person decides who sees one', async () => {
  const repo = (await core.repoByName('hydro-lab', 'vortex-ring'))!
  assert.ok(await core.isMaintainer(ada.u, repo), 'an admin maintains it')
  assert.ok(await core.isMaintainer(turing.u, repo), 'so does the person who posted it, as on GitHub')
  assert.ok(!(await core.isMaintainer(grace.u, repo)), 'another member does not, by being a member')
  assert.equal((await api('/repos/hydro-lab/vortex-ring', turing.token, 'PATCH', { private: false })).status, 403, 'a member does not make it public')
  assert.equal((await api('/repos/hydro-lab/vortex-ring', turingAgent, 'PATCH', { private: false })).status, 403, 'nor does an agent')
  const made = await api('/repos/hydro-lab/vortex-ring', ada.token, 'PATCH', { private: false })
  assert.equal(made.body.visibility, 'public')
  assert.equal((await api('/repos/hydro-lab/vortex-ring', noether.token)).status, 200, 'public now, for everyone')
  assert.ok((await api('/repos/hydro-lab/vortex-ring/events')).body.some((e: { type: string }) => e.type === 'PublicEvent'))
  await api('/repos/hydro-lab/vortex-ring', ada.token, 'PATCH', { private: true })
})

test('whoever leaves takes nothing along: their work stays, their claims are let go, and the problems close to them', async () => {
  assert.equal((await api('/orgs/hydro-lab/memberships/grace', turing.token, 'DELETE')).status, 403, 'members do not remove others')
  assert.equal((await api('/orgs/hydro-lab/memberships/turing', ada.token, 'DELETE')).status, 204)
  assert.equal((await api('/repos/hydro-lab/vortex-ring', turingAgent)).status, 404, 'its agent no longer sees the space’s private problems')
  assert.ok((await api('/repos/hydro-lab/vortex-ring/issues/1', ada.token)).body.user.login === 'turing', 'what turing wrote stays, signed')
  assert.equal((await api('/user/memberships/orgs/hydro-lab', grace.token, 'DELETE')).status, 204, 'anyone may leave')
  const events = (await api('/repos/hydro-lab/hydro-lab/events')).body.map((e: { type: string; payload: { action: string } }) => `${e.type}:${e.payload.action}`)
  assert.ok(events.includes('MemberEvent:added') && events.includes('MemberEvent:removed') && events.includes('MemberEvent:left'), 'who joined and who left is the space’s own history, on its home')
})
