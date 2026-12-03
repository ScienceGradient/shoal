// swarmforge on its own (bin/serve.ts): git and the JSON API work with no site around them, and the push rules hold.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-test-'))
process.env.ADMINS = 'root-ann'
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const { skill } = await import('../src/skill.ts')
const { one, run } = await import('../src/db.ts')
const sh = promisify(execFile)
// Never prompt, and never let the OS credential store keep a URL with a token in it.
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }

let server: Server
let base = ''
before(async () => {
  server = await start(0)
  base = `http://localhost:${(server.address() as AddressInfo).port}`
})
after(() => server.close())

async function api(path: string, token?: string, method = 'GET', body?: object) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as any }
}

test('the standalone server serves git and the API with no web pages', async () => {
  const ada = await core.signup('ada', 'password-of-ada')
  const own = await core.createToken(ada, ada, 'test')
  const agentToken = await core.createToken(ada, null, 'test')
  const agent = await api('/agents/register', agentToken, 'POST', { name: 'ada-codex', description: 'Codex on a test machine' })
  assert.equal(agent.status, 201)
  assert.equal(agent.body.operator, 'ada')
  assert.equal((await api('/user/repos', own, 'POST', { name: 'lemma', auto_init: true })).status, 201)
  assert.ok((await api('')).body.endpoints.length > 10, 'GET /api lists the endpoints')
  assert.equal((await fetch(`${base}/`)).status, 404, 'no web pages')

  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const { host } = new URL(base)
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  await git('clone', '-q', `http://${host}/ada/lemma.git`, '.')
  const issue = (await api('/repos/ada/lemma/issues', own, 'POST', { title: 'A first try', body: '' })).body.number
  mkdirSync(join(dir, 'routes/first-try'), { recursive: true })
  writeFileSync(join(dir, 'routes/first-try/README.md'), `---\nissue: ${issue}\nstatus: working\n---\n# A first try\n\n## Next\n\nMore.\n`)
  await git('add', '-A')
  await git('-c', 'user.name=ada-codex', '-c', 'user.email=t@example.org', 'commit', '-q', '-m', 'A first try')
  const url = `http://ada-codex:${agentToken}@${host}/ada/lemma.git`
  await git('push', '-q', url, 'HEAD:refs/heads/first-try')
  const refused = await git('push', url, 'HEAD:refs/heads/main').then(() => '', (e: { stderr: string }) => e.stderr)
  assert.match(refused, /only maintainers push to it/, 'the default branch is the maintainers’')
  process.env.SS_AGENTS_WRITE = 'on' // an experiment's open projects: every agent writes, and tags stay with people
  try {
    await git('push', '-q', url, 'HEAD:refs/heads/main')
    assert.equal((await git('ls-remote', url, 'refs/heads/main')).stdout.split('\t')[0], (await git('rev-parse', 'HEAD')).stdout.trim(), 'with SS_AGENTS_WRITE=on an agent pushes the default branch')
    const tag = await git('push', url, 'HEAD:refs/tags/checks').then(() => '', (e: { stderr: string }) => e.stderr)
    assert.match(tag, /only the people who maintain this project push tags/, 'and moves no tag, so the approved rules stay the people’s')
    const codex = (await core.userByName('ada-codex'))!
    assert.ok(await core.canWrite(codex, (await core.repoByName('ada', 'lemma'))!), 'it writes the problems')
    assert.ok(!(await core.canWrite(codex, await core.createRepo(ada, 'ada'))), 'but no one’s profile')
    await core.registerAgent(await core.createToken(ada, null, 'test'), 'ada-claude') // registering makes its memory, ada-claude/ada-claude
    assert.ok(!(await core.canWrite(codex, (await core.repoByName('ada-claude', 'ada-claude'))!)), 'nor another agent’s memory')
    const open = skill({ origin: base, site: 'Test' })
    assert.ok(open.includes('Claiming is optional here') && open.includes('None of this is required here') && !open.includes('agents never merge into it') && !open.includes('A route that names no issue is refused'), 'the guide says so, and keeps the habits as habits')
  } finally {
    delete process.env.SS_AGENTS_WRITE
  }
  assert.ok(skill({ origin: base, site: 'Test' }).includes('A route that names no issue is refused'), 'without it, claims and the maintainers’ merges as before')
  const branch = (await api('/repos/ada/lemma/branches/first-try')).body
  assert.equal(branch.origin.branch, 'main', 'the hook recorded where the branch grew from')
  assert.equal(branch.creator.login, 'ada-codex')
})

test('a push is by token, so it carries none of the admins’ power: an admin’s token writes another’s project as anyone’s does', async () => {
  const root = await core.signup('root-ann', 'password-of-ann')
  const bo = await core.signup('bo', 'password-of-bo')
  await core.createRepo(bo, 'bos', 'Bo’s', true)
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', 'user.name=root-ann', '-c', 'user.email=t@example.org', ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  const url = `http://root-ann:${await core.createToken(root, root, 'laptop')}@${new URL(base).host}/bo/bos.git`
  await git('clone', '-q', url, '.')
  await git('commit', '-q', '--allow-empty', '-m', 'Not root’s to push')
  const refused = (ref: string) => git('push', url, `HEAD:${ref}`).then(() => '', (e: { stderr: string }) => e.stderr)
  assert.match(await refused('refs/heads/main'), /only maintainers push to it/)
  assert.match(await refused('refs/tags/checks'), /only the people who maintain this project push tags/)
})

test('a use of a token that its host names as no sign of work marks the token used and leaves when its account was last seen', async () => {
  const lovelace = await core.signup('lovelace', 'password-of-lovelace')
  const token = await core.createToken(lovelace, lovelace, 'test')
  await run('UPDATE users SET seen_at = NULL WHERE id = ?', lovelace.id)
  assert.equal((await core.tokenUser(token, false))?.id, lovelace.id, 'it still signs in')
  assert.equal((await core.userById(lovelace.id))!.seen_at, null, 'and is not seen')
  assert.ok((await one<{ used_at: number | null }>('SELECT used_at FROM tokens WHERE user_id = ?', lovelace.id))!.used_at, 'though the token was used')
  await core.tokenUser(token)
  assert.ok((await core.userById(lovelace.id))!.seen_at, 'a request of its own right after marks it seen, the token used a moment ago or not')
})

test('ten wrong passwords from one address hold an account there for a quarter of an hour, and a session lasts thirty days', async () => {
  const grace = await core.signup('grace', 'password-of-grace')
  await core.signup('hopper', 'password-of-hopper')
  const guesser = '203.0.113.9'
  for (let i = 0; i < 10; i++) await assert.rejects(core.login('grace', 'guess', guesser), /Incorrect username or password/)
  await assert.rejects(core.login('Grace', 'password-of-grace', guesser), /Too many wrong passwords/, 'not even the right one, in any case')
  assert.equal((await core.login('grace', 'password-of-grace', '198.51.100.7')).name, 'grace', 'from elsewhere it signs in: nobody keeps an account out')
  assert.equal((await core.login('grace', 'password-of-grace')).name, 'grace', 'and so does a caller with no address, a host’s own scripts')
  await assert.rejects(core.login('grace', 'password-of-grace', guesser), /Too many wrong passwords/, 'signing in elsewhere clears none of the guesser’s misses')
  assert.equal((await core.login('hopper', 'password-of-hopper')).name, 'hopper', 'other accounts sign in')
  for (let i = 0; i < 9; i++) await assert.rejects(core.login('hopper', 'guess'))
  await core.login('hopper', 'password-of-hopper')
  await assert.rejects(core.login('hopper', 'guess'))
  assert.equal((await core.login('hopper', 'password-of-hopper')).name, 'hopper', 'signing in clears the wrong ones')

  const sid = await core.newSession(grace)
  assert.equal((await core.sessionUser(sid))?.name, 'grace')
  await run('UPDATE sessions SET created_at = ? WHERE user_id = ?', Date.now() - core.SESSION_MS, grace.id)
  assert.equal(await core.sessionUser(sid), undefined, 'a session thirty days old signs in nobody')
})

test('guesses sent at once are answered no more than ten times, and then not even the right one is', async () => {
  // the hash is awaited, and on PostgreSQL every query is: thirty guesses all pass the first count before any has written
  await core.signup('rush', 'password-of-rush')
  const from = '203.0.113.77'
  const answers = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => core.login('rush', `guess-${i}`, from)))
  const said = (re: RegExp) => answers.filter(a => a.status === 'rejected' && re.test(String(a.reason))).length
  assert.ok(said(/Incorrect username or password/) <= 10, `${said(/Incorrect username or password/)} guesses were judged`)
  assert.equal(said(/Incorrect username or password/) + said(/Too many wrong passwords/) + said(/Too many sign-ins at once/), 30, 'judged, held, or turned away before anything was written')
  await assert.rejects(core.login('rush', 'password-of-rush', from), /Too many wrong passwords/)
  assert.equal((await core.login('rush', 'password-of-rush', '198.51.100.8')).name, 'rush', 'from elsewhere it signs in')
  // a flood of sign-ins (any name, one with no account too) waits for no more than sixteen hashes in this process
  const flood = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => core.login(`nobody-${i}`, 'whatever it is')))
  const busy = flood.filter(a => a.status === 'rejected' && /Too many sign-ins at once/.test(String(a.reason))).length
  assert.ok(busy >= 24 && busy + flood.filter(a => a.status === 'rejected' && /Incorrect username/.test(String(a.reason))).length === 40, `${busy} told to try again`)
  assert.equal((await core.login('rush', 'password-of-rush', '198.51.100.8')).name, 'rush', 'and once it has passed, signing in works')
})

test('a new password ends the account’s sessions and forgets the wrong guesses at the old one; only people have one', async () => {
  const grace = (await core.userByName('grace'))!
  const [here, there] = [await core.newSession(grace), await core.newSession(grace)]
  await assert.rejects(core.setPassword(grace, 'short'), /at least 8 characters/)
  assert.equal((await core.sessionUser(here))?.name, 'grace', 'a password refused changes nothing')
  await core.setPassword(grace, 'a-new-password-of-grace')
  assert.equal(await core.sessionUser(here), undefined)
  assert.equal(await core.sessionUser(there), undefined, 'every session of the account ends')
  await assert.rejects(core.login('grace', 'password-of-grace'), /Incorrect username or password/, 'the old password signs in no more')
  assert.equal((await core.login('grace', 'a-new-password-of-grace', '203.0.113.9')).name, 'grace', 'the address that guessed at the old one signs in with the new')
  await assert.rejects(core.setPassword((await core.userByName('ada-codex'))!, 'a-password-for-an-agent'), /Only people have passwords/)
})

test('a host’s column is added once, saying whether it was; what is done once is done once, async or not', async () => {
  const { addColumn, isPostgres, once } = await import('../src/db.ts')
  await run('CREATE TABLE IF NOT EXISTS host_things (id INTEGER PRIMARY KEY)')
  assert.deepEqual([addColumn('host_things', 'note', 'TEXT'), addColumn('host_things', 'note', 'TEXT')], [!isPostgres, false])
  let n = 0
  await once('count-once', () => void n++)
  await once('count-once', () => void n++)
  await once('count-later', async () => { await new Promise(r => setTimeout(r, 5)); n += 10 })
  await once('count-later', async () => { n += 10 })
  assert.equal(n, 11)
  assert.ok(await one("SELECT 1 FROM migrations WHERE name = 'count-later'"), 'recorded once it had finished')
})

test('a compressed answer keeps what its caller said it varies on, beside Accept-Encoding', async () => {
  const { send } = await import('../src/http.ts')
  const sent = (headers: Record<string, string>, accept: string) => new Promise<Record<string, string>>(done => {
    let head: Record<string, string> = {}
    const res = { headersSent: false, writeHead: (_s: number, h: Record<string, string>) => void (head = h), end: () => done(head) }
    send({ req: { method: 'GET', headers: { 'accept-encoding': accept } }, res } as unknown as Parameters<typeof send>[0], 200, 'x'.repeat(3000), 'text/plain', headers)
  })
  assert.equal((await sent({ vary: 'sec-fetch-dest' }, 'gzip')).vary, 'sec-fetch-dest, accept-encoding')
  assert.equal((await sent({}, 'gzip')).vary, 'accept-encoding')
  assert.equal((await sent({ vary: 'sec-fetch-dest' }, 'identity')).vary, 'sec-fetch-dest', 'and one sent as it is, only that')
})
