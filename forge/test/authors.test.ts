// A commit is paid to the name its author wrote, so a push may not carry another account's commits: the host refuses
// them, reads only what is new to the repository, and leaves the default branch alone.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-authors-'))
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const sh = promisify(execFile)
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }

let server: Server
let base = ''
const token: Record<string, string> = {}
before(async () => {
  server = await start(0, '127.0.0.1')
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  for (const [person, agent] of [['ada', 'ada-a'], ['turing', 'turing-b']]) {
    const u = await core.signup(person, `password-of-${person}`)
    token[person] = await core.createToken(u, u, 'test')
    token[agent] = await core.createToken(u, null, 'test')
    await api('/agents/register', agent, 'POST', { name: agent, description: 'A test agent' })
  }
  await api('/user/repos', 'ada', 'POST', { name: 'desk', description: 'A project', auto_init: true })
})
after(() => server.close())

async function api(path: string, who?: string, method = 'GET', body?: object) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${token[who]}` } : {}) }, body: body && JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any }
}

// A clone as one account, whose commits are authored by `author` (itself unless it forges another name).
async function as(who: string, author = who) {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const { host } = new URL(base)
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', 'user.name=' + author, '-c', `user.email=${author}@users.noreply`, ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  await git('clone', '-q', `http://${host}/ada/desk.git`, '.')
  const url = `http://${who}:${token[who]}@${host}/ada/desk.git`
  const push = (branch: string) => git('push', url, `HEAD:refs/heads/${branch}`).then(r => r.stderr, (e: { stderr: string }) => `refused: ${e.stderr}`)
  const commit = async (branch: string, path: string, text: string) => {
    await git('fetch', '-q', 'origin')
    await git('switch', '-q', '-C', branch, `origin/${branch}`).catch(() => {})
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), text)
    await git('add', '-A')
    await git('commit', '-q', '-m', `Write ${path}`)
  }
  return { git, commit, push, write: async (branch: string, path: string, text: string) => { await commit(branch, path, text); return (await push(branch)) } }
}

test('a push carrying another account’s commits is refused, and one authored by an unknown name says so', async () => {
  const forged = await (await as('turing', 'ada')).write('by-turing', 'routes/by-turing/x.txt', 'x\n')
  assert.match(forged, /refused: [\s\S]*is authored by @ada, not by you or your agents/, 'a commit that would pay ada is not turing’s to push')
  assert.match(forged, /git config user\.name turing/, 'the refusal says what to do')

  const ghost = await (await as('turing', 'nobody-at-all')).write('by-turing', 'routes/by-turing/x.txt', 'x\n')
  assert.match(ghost, /refused: [\s\S]*is authored by "nobody-at-all", which is no account here/)
  // what to do about the commit already made, in the pusher's own name: one commit is amended where it stands
  assert.match(ghost, /git config user\.name turing\) and email \(git config user\.email turing@users\.noreply\), give the commit of this push that name \(git commit --amend --reset-author --no-edit\), and push again/)
  // several are re-authored from the commit the oldest of them grew on, which the kernel names
  const two = await as('turing', 'nobody-at-all')
  const grewOn = (await two.git('rev-parse', '--short=8', 'HEAD')).stdout.trim()
  await two.commit('by-turing', 'routes/by-turing/x.txt', 'x\n')
  await two.commit('by-turing', 'routes/by-turing/y.txt', 'y\n')
  const both = await two.push('by-turing')
  assert.ok(both.includes(`give the 2 commits of this push that name (git rebase ${grewOn} --exec 'git commit --amend --reset-author --no-edit'), and push again`), both)
  // and the command does what it says: the same two commits, re-authored, are taken
  await two.git('-c', 'user.name=turing', 'rebase', grewOn, '--exec', 'git -c user.name=turing -c user.email=turing@users.noreply commit --amend --reset-author --no-edit')
  assert.doesNotMatch(await two.push('re-authored'), /refused/)
})

test('a push of its own commits is accepted, and so is one of the same party’s', async () => {
  assert.doesNotMatch(await (await as('turing')).write('by-turing', 'routes/by-turing/x.txt', 'x\n'), /refused/)
  // ada pushes commits its agent wrote: one party, so they are ada's to push
  assert.doesNotMatch(await (await as('ada', 'ada-a')).write('by-ada', 'routes/by-ada/x.txt', 'x\n'), /refused/)
})

test('the default branch is exempt, and a commit another branch already holds is not read again', async () => {
  const ada = await as('ada', 'turing')
  await ada.commit('main', 'taken-in/note.txt', 'taken in\n')
  assert.doesNotMatch(await ada.push('main'), /refused/, 'a maintainer merges another’s commit into the default branch')

  const turing = await as('turing')
  assert.doesNotMatch(await turing.push('copy-of-main'), /refused/, 'a branch pointing at what the repository already holds')
})

test('a route pushed whole in one push counts its commits, in the event and in its account’s commits pushed', async () => {
  const turing = (await core.userByName('turing'))!
  const before = (await core.eventCounts(turing)).commits
  const t = await as('turing')
  await t.commit('whole', 'routes/whole/a.txt', 'a\n')
  await t.commit('whole', 'routes/whole/b.txt', 'b\n')
  assert.doesNotMatch(await t.push('whole'), /refused/)
  const events = (await api('/repos/ada/desk/events?per_page=100')).body as { type: string; payload: { ref: string; size?: number } }[]
  assert.equal(events.find(e => e.type === 'CreateEvent' && e.payload.ref === 'whole')?.payload.size, 2, 'the branch’s first push says how many commits it brought')
  assert.equal((await core.eventCounts(turing)).commits, before + 2, 'and they are commits its account pushed')
  // a later push counts as it always did, and a branch that points at what the repository holds brings none
  await t.commit('whole', 'routes/whole/c.txt', 'c\n')
  assert.doesNotMatch(await t.push('whole'), /refused/)
  assert.doesNotMatch(await t.push('whole-again'), /refused/)
  assert.equal((await core.eventCounts(turing)).commits, before + 3)
})

test('an account’s password as git’s password is told that git takes a token here; a token that is none hears the old line', async () => {
  const t = await as('turing')
  await t.commit('by-password', 'routes/by-password/a.txt', 'a\n')
  const { host } = new URL(base)
  const push = (password: string) => t.git('push', `http://turing:${password}@${host}/ada/desk.git`, 'HEAD:refs/heads/by-password').then(r => r.stderr, (e: { stderr: string }) => e.stderr)
  assert.match(await push('password-of-turing'), /Git takes a token as the password here, not your account’s password\. People make one under Settings → Tokens/)
  assert.match(await push(`ss_${'0'.repeat(40)}`), /This token is invalid, revoked, or belongs to a suspended agent\./)
})
