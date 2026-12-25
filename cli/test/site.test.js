// The whole line against a real local Shoal site, in a home folder of its own: `shoal login` with one approval, the
// plugin installed by the clients' own plugin commands (the real Claude Code, Codex and Copilot CLI found on this
// computer; their configs live in this test's home), hooks reporting a session's state to the site, the earlier kit's
// hooks taken out, status, doctor, a second login that asks nobody, and logout. No model is called.
//
// SHOAL_SITE_REPO names a Shoal site checkout (it has src/server.ts), else the one this folder sits in; without one,
// or without a test database (PG_TEST_URL, or the site's npm test), the test is skipped.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { SITE_REPO, testDatabase, testDb } from './team-site.js'
// a schema of its own in the test database (test/team-site.js), never the database DATABASE_URL named before
const skip = !SITE_REPO || !existsSync(join(SITE_REPO, 'src', 'server.ts')) || !testDb
let scratch
const CLI = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const sh = promisify(execFile)

let server, base = '', site, bo, data
const home =mkdtempSync(join(tmpdir(), 'shoal-cli-home-'))
const bin = join(home, 'clients')
const env = (more = {}) => ({ HOME: home, SHOAL_APP_DIRS: '', PATH: `${join(home, '.local', 'bin')}:${bin}:/usr/bin:/bin`, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', TERM: 'dumb', SHOAL_NO_LINK_HANDLER: '1', SHOAL_NO_STANDBY: '1', ...more })
const shoal = (args, more = {}, cwd = home) => sh(process.execPath, [CLI, ...args], { env: env(more), cwd, timeout: 240_000 })
const launched = (args, input, more = {}, cwd = home) => new Promise(done => {
  const p = spawn(join(home, '.shoal', 'bin', 'shoal'), args, { env: env(more), cwd })
  let out = '', err = ''
  p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { err += b })
  p.on('close', code => done({ out: out.trim(), err: err.trim(), code }))
  p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input))
})
const json = f => JSON.parse(readFileSync(join(home, f), 'utf8'))
// the Codex inside ChatGPT's app, which login takes for Codex where none is on the PATH
const APP = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
const real = c => { try { return realpathOf(c) } catch { return c === 'codex' && existsSync(APP) ? APP : null } }
function realpathOf(c) {
  for (const d of (process.env.PATH || '').split(':')) { const p = join(d, c); if (existsSync(p)) return p }
  throw new Error(c)
}
const clientList = ['claude', 'codex', 'copilot'].filter(real)
const jsonOf = out => JSON.parse(out.slice(out.search(/[[{]/)))

before(async () => {
  if (skip) return
  scratch = await testDatabase()
  process.env.DATA_DIR = data = mkdtempSync(join(tmpdir(), 'shoal-cli-site-'))
  process.env.HOST = '127.0.0.1'
  site = {
    server: await import(join(SITE_REPO, 'src', 'server.ts')),
    core: await import(join(SITE_REPO, 'src', 'core.ts')),
    agents: await import(join(SITE_REPO, 'src', 'agents.ts')),
    db: await import(join(SITE_REPO, 'src', 'db.ts')),
  }
  server = await site.server.start(0)
  base = `http://127.0.0.1:${server.address().port}`
  bo = await site.core.signup('bo', 'test-password')
  mkdirSync(bin)
  for (const c of [...clientList, 'git', 'npm', 'tar']) symlinkSync(real(c), join(bin, c))
  symlinkSync(process.execPath, join(bin, 'node'))
})
// the home and the site's data go with the run: a run left a megabyte or two behind each time, and real clients far more
after(async () => {
  server?.close()
  for (const d of [home, data]) if (d) rmSync(d, { recursive: true, force: true })
  if (scratch) { try { await (await import(join(SITE_REPO, 'swarmforge', 'src', 'db.ts'))).closeDatabase() } catch {} await scratch.drop() }
})

// the person, approving whatever this computer asks for (a click on the page, here)
async function approving(run) {
  const t = setInterval(async () => {
    for (const r of await site.db.all("SELECT code FROM connects WHERE state = 'pending' AND device IS NOT NULL")) await site.agents.approve(bo, r.code).catch(() => {})
  }, 200)
  try { return await run } finally { clearInterval(t) }
}
const host = () => new URL(base).host

test('one line signs the computer in: an agent a client, a key each, the plugin through each client’s own plugin commands, the leave to read, and the person’s own settings kept', { skip }, async () => {
  // what the person had before: their own Claude Code settings, and the hooks of the site's earlier kit
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(npm test:*)'] }, hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }, { hooks: [{ type: 'command', command: 'python3 /x/.shoal/shoal.py hook Stop claude-code' }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: 'python3 /x/.shoal/shoal.py hook SessionStart claude-code' }] }],
  } }))
  const t0 = Date.now()
  const out = await approving(shoal(['login', '--site', base, '--no-open']))
  const seconds = (Date.now() - t0) / 1000
  assert.match(out.stdout, /Tell your human, in your own message: approve this computer at \S+\/connect\/[A-Z0-9-]+/)
  const conf = json(`.shoal/agent.${host()}.json`)
  const ids = { claude: 'claude-code', codex: 'codex', copilot: 'copilot' }
  assert.deepEqual(Object.keys(conf.agents).sort(), clientList.map(c => ids[c]).sort())
  assert.equal(conf.operator, 'bo')
  for (const name of Object.values(conf.agents)) assert.equal(statSync(join(home, '.config', host(), `${name}.json`)).mode & 0o777, 0o600)
  assert.equal(json('.shoal/config.json').site, base)
  // the CLI's own copy and its launcher, and `shoal` where terminals look
  assert.ok(existsSync(join(home, '.shoal', 'cli', VERSION, 'bin', 'shoal.js')))
  assert.ok(lstatSync(join(home, '.local', 'bin', 'shoal')).isSymbolicLink())
  assert.equal(readlinkSync(join(home, '.local', 'bin', 'shoal')), join(home, '.shoal', 'bin', 'shoal'))
  // the person's settings are as they were, without the earlier kit's hooks; with the leave to read
  const s = json('.claude/settings.json')
  assert.equal(s.model, 'opus')
  assert.deepEqual(s.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] })
  assert.ok(s.permissions.allow.includes('Bash(npm test:*)') && s.permissions.allow.includes('Bash(shoal brief:*)'))
  for (const x of ['api', 'send', 'save']) assert.ok(s.permissions.allow.includes(`Bash(shoal ${x}:*)`), x)
  assert.ok(!s.permissions.allow.includes('Bash(shoal:*)'))
  // the plugin, installed by each client, as each client's own list says
  if (clientList.includes('claude')) {
    const list = jsonOf((await sh('claude', ['plugin', 'list', '--json'], { env: env() })).stdout)
    assert.ok(list.some(p => p.id === 'shoal@shoal' && p.enabled), 'Claude Code lists shoal@shoal')
    const hooks = json('.shoal/plugins/claude-code/shoal/hooks/hooks.json').hooks
    assert.ok(hooks.SessionStart[0].hooks[0].command.endsWith('/.shoal/bin/shoal hook SessionStart claude-code'))
    assert.equal(hooks.Stop[0].hooks[1].asyncRewake, true)
  }
  if (clientList.includes('codex')) {
    const list = jsonOf((await sh('codex', ['plugin', 'list', '--json'], { env: env() })).stdout)
    assert.ok(list.installed.some(p => p.pluginId === 'shoal@shoal' && p.enabled), 'Codex lists shoal@shoal')
    const rules = readFileSync(join(home, '.codex', 'rules', 'shoal.rules'), 'utf8')
    for (const x of ['brief', 'api', 'send', 'save']) assert.ok(rules.includes(`pattern=["shoal","${x}"]`), x)
    assert.ok(!rules.includes('pattern=["shoal"]'))
    // its hooks are trusted already, through Codex's own app-server: nothing to answer at its next start
    const cfg = readFileSync(join(home, '.codex', 'config.toml'), 'utf8')
    for (const e of ['session_start', 'user_prompt_submit', 'post_tool_use', 'permission_request', 'stop', 'session_end']) {
      assert.match(cfg, new RegExp(`\\[hooks\\.state\\."shoal@shoal:hooks/hooks\\.json:${e}:0:0"\\]\\ntrusted_hash = "sha256:[0-9a-f]{64}"\\ntrusted_content_hash = "sha256:[0-9a-f]{64}"`), e)
    }
  }
  if (clientList.includes('copilot')) assert.match((await sh('copilot', ['plugin', 'list'], { env: env() })).stdout, /shoal@shoal/)
  assert.match(readFileSync(join(home, '.agents', 'skills', 'shoal', 'SKILL.md'), 'utf8'), /^---\nname: shoal/)
  console.log(`# login took ${seconds.toFixed(1)} s for ${clientList.join(', ')}`)
})

test('a session that works here reports through the plugin’s hooks: the brief at its start, then working, waiting and idle, on the site', { skip }, async () => {
  const conf = json(`.shoal/agent.${host()}.json`)
  const name = conf.agents['claude-code'] || Object.values(conf.agents)[0]
  const client = Object.entries(conf.agents).find(([, n]) => n === name)[0]
  // a session that ran `shoal` works here from then on
  const read = await sh(join(home, '.shoal', 'bin', 'shoal'), ['brief'], { env: env({ CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'cli-s1' }) })
  assert.match(read.stdout, /^# /)
  const t0 = Date.now()
  const start = await launched(['hook', 'SessionStart', client], { session_id: 'cli-s1', hook_event_name: 'SessionStart', cwd: home })
  const hookMs = Date.now() - t0
  assert.equal(start.code, 0, start.err)
  assert.match(start.out, client === 'codex' ? /"additionalContext":"# / : /^# /)
  const state = async () => ({ ...await site.db.one('SELECT s.state, s.reason, s.kit, s.client FROM agent_sessions s JOIN users u ON u.id = s.user_id WHERE u.name = ? AND s.session = ?', name, 'cli-s1') })
  assert.equal((await state()).state, 'idle')
  await launched(['hook', 'UserPromptSubmit', client], { session_id: 'cli-s1', cwd: home })
  assert.deepEqual(await state(), { state: 'working', reason: null, kit: '16', client })
  await launched(['hook', 'Notification', client], { session_id: 'cli-s1', cwd: home, notification_type: 'permission_prompt' })
  assert.equal((await state()).state, 'waiting')
  await launched(['hook', 'Stop', client], { session_id: 'cli-s1', cwd: home })
  assert.equal((await state()).state, 'idle')
  // a session of the person's own, in a folder that is no clone of the site's, says nothing
  await launched(['hook', 'UserPromptSubmit', client], { session_id: 'their-own', cwd: home })
  assert.equal(await site.db.one('SELECT state FROM agent_sessions WHERE session = ?', 'their-own'), undefined)
  // a hook that cannot reach the site still lets the client go on
  const down = await launched(['hook', 'UserPromptSubmit', client], { session_id: 'cli-s1', cwd: home }, { SHOAL_SITE: 'http://127.0.0.1:9' })
  assert.equal(down.code, 0)
  console.log(`# a SessionStart hook (brief included) took ${hookMs} ms`)
})

// The clients themselves, started for real in a clone of a project of the site: they run the plugin's hooks. With a key
// no model takes, a session starts, takes the prompt and ends at the failed call; no model is reached. SHOAL_REAL_CLIENTS
// asks for it, since the clients call their vendors' APIs (and are refused).
test('the real clients run the plugin’s hooks: Claude Code and Codex report a session of theirs in a clone of the site’s project', { skip: skip || !process.env.SHOAL_REAL_CLIENTS }, async () => {
  await site.core.createRepo(bo, 'probe', 'a probe', true)
  const work = join(home, 'work')
  mkdirSync(work, { recursive: true })
  await sh(join(home, '.shoal', 'bin', 'shoal'), ['clone', 'bo/probe'], { env: env({ SHOAL_CLIENT: 'claude-code' }), cwd: work })
  const dir = join(work, 'probe'), log = join(home, 'hooks.log')
  // stdin closed, as a person's terminal hands nothing: `codex exec` would wait on an open pipe for more prompt
  const ran = (cmd, args, more) => new Promise(done => {
    writeFileSync(log, '')
    const p = spawn(join(bin, cmd), args, { env: env({ SHOAL_HOOK_LOG: log, ...more }), cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] })
    const t = setTimeout(() => p.kill('SIGKILL'), 120_000)
    p.on('close', () => { clearTimeout(t); done(readFileSync(log, 'utf8')) })
  })
  if (clientList.includes('claude')) {
    const fired = await ran('claude', ['-p', 'hello'], { ANTHROPIC_API_KEY: 'sk-ant-invalid' })
    for (const e of ['sessionstart', 'userpromptsubmit', 'sessionend']) assert.match(fired, new RegExp(`^${e} claude-code `, 'm'), fired)
  }
  if (clientList.includes('codex')) {
    const fired = await ran('codex', ['exec', '--skip-git-repo-check', 'hello'], { OPENAI_API_KEY: 'sk-invalid' })
    for (const e of ['sessionstart', 'userpromptsubmit', 'sessionend']) assert.match(fired, new RegExp(`^${e} codex `, 'm'), fired)
  }
  const seen = await site.db.all("SELECT s.client, s.state FROM agent_sessions s WHERE s.session NOT IN ('cli-s1', 'their-own')")
  assert.ok(seen.length >= clientList.filter(c => c !== 'copilot').length, JSON.stringify(seen))
})

// What a sandboxed agent can write in its clone (hooks, core.fsmonitor, a pushurl elsewhere) must not run, or be used,
// when `shoal push` takes the clone out of the sandbox; and a clone holds no token, its credential helper is this CLI.
test('a clone holds no token; shoal push runs nothing of the clone’s own and goes to the site alone; plain git push works through the credential helper', { skip }, async () => {
  const repo0 = await site.core.createRepo(bo, 'push-probe', 'p', true)
  await site.core.createIssue(bo, repo0, { title: 'one', body: 'x' })
  await site.core.createIssue(bo, repo0, { title: 'two', body: 'y' })
  const conf = json(`.shoal/agent.${host()}.json`)
  const client = conf.agents.codex ? 'codex' : Object.keys(conf.agents)[0]
  const work = join(home, 'push-work')
  mkdirSync(work, { recursive: true })
  const shoalIn = (args, cwd) => sh(join(home, '.shoal', 'bin', 'shoal'), args, { env: env({ SHOAL_CLIENT: client }), cwd }).catch(e => e)
  await shoalIn(['clone', 'bo/push-probe'], work)
  const repo = join(work, 'push-probe'), cfg = readFileSync(join(repo, '.git', 'config'), 'utf8')
  assert.doesNotMatch(cfg, /Bearer|extraHeader/, 'no token in the clone')
  assert.match((await sh('git', ['-C', repo, 'config', '--get-all', `credential.${base}.helper`])).stdout, /^\n!".*\.shoal\/bin\/shoal" credential\n$/)
  const git = (...a) => sh('git', ['-C', repo, ...a], { env: env() })
  writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${home}/hook-ran\n`, { mode: 0o755 })
  writeFileSync(join(home, 'fsmon.sh'), `#!/bin/sh\ntouch ${home}/fsmonitor-ran\n`, { mode: 0o755 })
  await sh('git', ['init', '-q', '--bare', join(home, 'elsewhere.git')])
  await git('switch', '-q', '-c', 'probe-one')
  mkdirSync(join(repo, 'routes', 'probe-one'), { recursive: true })
  writeFileSync(join(repo, 'routes', 'probe-one', 'README.md'), '---\nissue: 1\nstatus: working\n---\nnotes\n')
  await git('add', '.'); await git('commit', '-q', '-m', 'Claim issue 1')
  await git('config', 'core.fsmonitor', join(home, 'fsmon.sh')); await git('config', 'remote.origin.pushurl', join(home, 'elsewhere.git'))
  const pushed = await shoalIn(['push'], repo)
  assert.match(`${pushed.stdout}${pushed.stderr}`, /Claimed #1/, `${pushed.stdout}${pushed.stderr}`)
  assert.equal(existsSync(join(home, 'hook-ran')), false, 'the clone’s pre-push hook did not run')
  assert.equal(existsSync(join(home, 'fsmonitor-ran')), false, 'its fsmonitor did not run')
  assert.equal((await sh('git', ['-C', join(home, 'elsewhere.git'), 'branch'])).stdout.trim(), '', 'its pushurl was not used')
  assert.match((await git('rev-parse', '--abbrev-ref', 'probe-one@{upstream}')).stdout, /origin\/probe-one/)
  for (const bad of [['push', '--receive-pack=/bin/sh'], ['push', 'a', 'b'], ['fetch', '../x']]) assert.match(String((await shoalIn(bad, repo)).stderr), /a branch name and nothing else/, bad.join(' '))
  // fetch: the site's branches arrive as origin/*, without the clone's hooks
  assert.match((await shoalIn(['fetch', 'main'], repo)).stdout, /Fetched 1 branch/)
  assert.ok((await git('rev-parse', '--verify', 'origin/main')).stdout.trim())
  // where no sandbox keeps git off the network (Claude Code), plain git pushes through the CLI's credential helper
  await git('config', '--unset', 'core.fsmonitor'); await git('config', '--unset', 'remote.origin.pushurl')
  await git('switch', '-q', '-c', 'probe-two', 'origin/main')
  mkdirSync(join(repo, 'routes', 'probe-two'), { recursive: true })
  writeFileSync(join(repo, 'routes', 'probe-two', 'README.md'), '---\nissue: 2\nstatus: working\n---\nnotes\n')
  await git('add', '.'); await git('commit', '-q', '-m', 'Claim issue 2')
  const plain = await sh('git', ['-C', repo, 'push', '-u', 'origin', 'HEAD'], { env: env() }).catch(e => e)
  assert.match(`${plain.stdout}${plain.stderr}`, /Claimed #2/, `${plain.stdout}${plain.stderr}`)
})

// A site that keeps lines about the work (its src/progress.ts; since the site's kit 10). The agent holds the claim
// the test above pushed.
test('shoal report leaves one line on the task the session is bound to, with what it named, and a refusal comes back as the site’s own line', { skip: skip || !existsSync(join(SITE_REPO, 'src', 'progress.ts')) }, async () => {
  const conf = json(`.shoal/agent.${host()}.json`)
  const client = conf.agents.codex ? 'codex' : Object.keys(conf.agents)[0]
  const say = args => sh(join(home, '.shoal', 'bin', 'shoal'), args, { env: env({ SHOAL_CLIENT: client, CODEX_THREAD_ID: 'cli-report' }) }).catch(e => e)
  const bound = await say(['task', 'bo/push-probe', '1'])
  assert.ok(!bound.code, bound.stderr)
  const said = await say(['report', 'It asks for a probe; I push one; the claim shows it worked.', '--file', 'routes/probe-one/README.md'])
  assert.equal(String(said.stdout).trim(), `said on the issue bo/push-probe#1: ${base}/bo/push-probe/issues/1#progress`, said.stderr)
  const rows = await site.db.all('SELECT n.issue, n.session, n.text, d.files FROM task_notes n LEFT JOIN task_note_details d ON d.note_id = n.id')
  assert.deepEqual(rows.map(r => [r.issue, r.session, r.text, typeof r.files === 'string' ? JSON.parse(r.files) : r.files]), [[1, 'cli-report', 'It asks for a probe; I push one; the claim shows it worked.', ['routes/probe-one/README.md']]])
  const no = await say(['report', 'bo/push-probe#99', 'a line'])
  assert.equal(no.code, 1)
  assert.equal(String(no.stderr).trim(), 'shoal: Issue not found.')
})

// What the site would have a person say to their agent for a hand-over in bo/push-probe, asked the way the command
// asks it (as the agent, by a command): {status, words} or {status, message}. A site older than the route answers 404.
async function handoff(login, q) {
  const { token } = json(`.config/${host()}/${login}.json`)
  const r = await fetch(`${base}/api/repos/bo/push-probe/handoff?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${token}`, 'user-agent': 'shoal-cli/e2e' } })
  return { status: r.status, ...await r.json().catch(() => ({})) }
}

// The site's own words for a hand-over in bo/push-probe, from the functions its pages copy them from (src/handoff.ts,
// src/web.ts continuePrompt): where the site has no route to give them (404), the command's copy must be these, word
// for word, the person's own words leading them.
async function siteWords(kind, n, { say = '', own = false, login } = {}) {
  const h = await import(join(SITE_REPO, 'src', 'handoff.ts')), web = await import(join(SITE_REPO, 'src', 'web.ts'))
  const repo = await site.core.repoByName('bo', 'push-probe')
  const user = login ? await site.core.userByName(login) : null
  const words = kind === 'take' ? await web.continuePrompt({ origin: base, user }, repo, web.trunkOf({ head: 'main' }), undefined, '', n)
    : kind === 'review' ? h.reviewPrompt(base, 'bo/push-probe', n, own, await h.reportChecks(repo)) : h.proposePrompt(base, 'bo/push-probe')
  return h.withOwn(words, say)
}

// What the app asks before it starts a client in a terminal of its own. The project is the one the push test made.
test('shoal run --print clones the task’s project to a folder of its own and says what run would start, and starts nothing', { skip }, async () => {
  const conf = json(`.shoal/agent.${host()}.json`)
  const client = ['claude-code', 'codex', 'copilot'].find(k => conf.agents[k]), login = conf.agents[client]
  const dir = join(home, 'Shoal', 'bo-push-probe-2')
  const asked = async () => JSON.parse((await shoal(['run', 'bo/push-probe#2', '--print'])).stdout)
  const o = await asked()
  // its first words are the site's for taking this issue, where the site has the route for them; else the command's own
  const said = await handoff(login, { kind: 'take', issue: 2 })
  assert.equal(o.prompt, said.status === 200 ? said.words : await siteWords('take', 2, { login }))
  if (said.status === 200) assert.equal(said.words, await siteWords('take', 2, { login }), 'the site gives the current web handover')
  assert.deepEqual(o, { client, login, program: { 'claude-code': 'claude', codex: 'codex', copilot: 'copilot' }[client], args: client === 'copilot' ? ['-i', o.prompt] : [o.prompt], cwd: dir,
    env: { SHOAL_TASK: 'bo/push-probe#2', SHOAL_CLIENT: client }, task: 'bo/push-probe#2', page: `${base}/bo/push-probe/issues/2`, prompt: o.prompt, kind: 'take', say: null })
  // the clone is the site's project, pushes as that agent and holds no token
  assert.equal((await sh('git', ['-C', dir, 'config', 'user.name'], { env: env() })).stdout.trim(), login)
  assert.ok((await sh('git', ['-C', dir, 'rev-parse', '--verify', 'origin/main'], { env: env() })).stdout.trim())
  assert.doesNotMatch(readFileSync(join(dir, '.git', 'config'), 'utf8'), /Bearer|extraHeader/)
  // asked again, the folder is used as it is; and the link that leads here reads as the same task, client and folder
  writeFileSync(join(dir, 'kept.txt'), 'x')
  assert.deepEqual(await asked(), o)
  assert.ok(existsSync(join(dir, 'kept.txt')))
  const link = JSON.parse((await shoal(['open-url', `shoal://v1/send?site=${encodeURIComponent(base)}&repo=bo/push-probe&issue=2`, '--print'])).stdout)
  assert.deepEqual(link, { ok: true, kind: 'take', say: null, site: base, task: o.task, repo: 'bo/push-probe', issue: 2, client, login, folder: dir, page: o.page })
})

// The other two kinds of hand-over, and a person's own words, against the site's own route: what the route says is what
// the client is told first, word for word, and what the route refuses is the command's one line. The pull request is
// from the branch the push test left.
test('shoal run hands over a pull request to review and a project to propose in, in the site’s own words with the person’s leading them', { skip }, async t => {
  const conf = json(`.shoal/agent.${host()}.json`)
  const client = ['claude-code', 'codex', 'copilot'].find(k => conf.agents[k]), login = conf.agents[client]
  const lead = (await import(join(SITE_REPO, 'src', 'handoff.ts'))).OWN_LEAD, { OWN_LEAD } = await import('../src/tools.js')
  assert.equal(OWN_LEAD, lead, 'the lead above a person’s own words is the site’s, word for word')
  const repo = await site.core.repoByName('bo', 'push-probe')
  const pr = await site.core.createPull(bo, repo, { title: 'Probe one', body: 'A line of notes.', head: 'probe-one', base: 'main' })
  const say = '先别动手：告诉我你怎么看'
  const run = args => shoal(['run', ...args, '--print']).then(r => JSON.parse(r.stdout), e => ({ refused: String(e.stderr).trim() }))
  // each kind as the route answers it: its words, its refusal, or (an older site) the command's own words
  const same = async (args, q, own) => {
    const [o, said] = [await run(args), await handoff(login, q)]
    if (said.status === 200) {
      assert.equal(o.prompt, said.words)
      assert.equal(said.words, await siteWords(q.kind, q.issue, { say: q.say, own, login }))
    }
    else if (said.status === 404) assert.equal(o.prompt, await siteWords(q.kind, q.issue, { say: q.say, own, login }), o.prompt)
    else assert.equal(o.refused, said.message)
    if (said.status !== 200) t.diagnostic(`${q.kind}: the site answered ${said.status}${said.message ? ` (${said.message})` : ''}`)
    return o
  }
  // bo opened it, the agent's own person: its side's, whose reviews it answers
  const reviewed = () => same([`bo/push-probe#${pr.number}`, '--kind', 'review', '--say', say], { kind: 'review', issue: pr.number, say }, true)
  // the pull request is the agent's own side's: with no review on it yet there is nothing to answer (the site says so)
  await reviewed()
  // whatever the words, the folder is the pull request's own, with its branch checked out
  const dir = join(home, 'Shoal', `bo-push-probe-${pr.number}`)
  assert.equal((await sh('git', ['-C', dir, 'symbolic-ref', '--short', 'HEAD'], { env: env() })).stdout.trim(), 'probe-one')
  assert.ok(existsSync(join(dir, 'routes', 'probe-one', 'README.md')))
  // once somebody else has reviewed it, the words are to answer that review
  await site.core.review(await site.core.signup('eve', 'test-password'), repo, pr, 'COMMENT', 'What does the probe show?')
  const review = await reviewed()
  if (!review.refused) assert.deepEqual({ ...review, prompt: 0, args: 0 }, { client, login, program: review.program, args: 0, cwd: dir, env: { SHOAL_TASK: `bo/push-probe#${pr.number}`, SHOAL_CLIENT: client }, task: `bo/push-probe#${pr.number}`, page: `${base}/bo/push-probe/pull/${pr.number}`, prompt: 0, kind: 'review', say })
  // an issue is no pull request: nothing is made for it
  const no = await run(['bo/push-probe#1', '--kind', 'review'])
  assert.match(no.refused, /#1 is an issue, not a pull request/)
  assert.equal(existsSync(join(home, 'Shoal', 'bo-push-probe-1')), false)
  const propose = await same(['bo/push-probe', '--kind', 'propose', '--say', say], { kind: 'propose', say })
  if (!propose.refused) assert.deepEqual({ ...propose, prompt: 0, args: 0 }, { client, login, program: propose.program, args: 0, cwd: join(home, 'Shoal', 'bo-push-probe'), env: { SHOAL_CLIENT: client }, task: 'bo/push-probe', page: `${base}/bo/push-probe`, prompt: 0, kind: 'propose', say })
  const link = JSON.parse((await shoal(['open-url', `shoal://v1/send?site=${encodeURIComponent(base)}&repo=bo/push-probe&kind=propose&say=${encodeURIComponent(say)}`, '--print'])).stdout)
  assert.deepEqual(link, { ok: true, kind: 'propose', say, site: base, task: 'bo/push-probe', repo: 'bo/push-probe', issue: null, client, login, folder: join(home, 'Shoal', 'bo-push-probe'), page: `${base}/bo/push-probe` })
})

// What 286 real sessions stumbled on (12-01), as the site's kit 11 answers it (its test/device.test.ts), against the
// site itself: `shoal task` printed nothing; a line said on a pull request named the issue's address; letting go of a
// claim was a clone, an edit and a push; `shoal get` lost owner/repo#n's #, gave base64 and refused pages; a long body
// meant shell quoting; `shoal wait --notify` was refused; a read-only home (Codex's workspace-write) unbound the session;
// `shoal guide results.md` was refused; an unknown command exited 0.
test('the site’s agent UX of 12-01 (kit 11) against the site itself: task says what it bound, report where its line shows, release lets go; get, api bodies, wait --notify and --repo, a read-only run folder, the guide’s pages, help', { skip }, async () => {
  const conf = json(`.shoal/agent.${host()}.json`)
  const client = conf.agents.codex ? 'codex' : Object.keys(conf.agents)[0], login = conf.agents[client]
  const agent = await site.core.userByName(login)
  const x = await site.core.createRepo(agent, 'binding', '', true)
  await site.core.createIssue(agent, x, { title: 'First thing' })
  await site.core.createBranch(agent, x, { name: 'second', from: 'main', issue: 1 })
  const notes = '---\nissue: 1\nstatus: working\n---\n# Second ünïcode\n'
  await site.core.commitFile(agent, x, 'second', 'routes/second/README.md', notes, 'Claim it')
  const pr = (await site.core.createPull(agent, x, { title: 'The second way', body: 'Closes #1.', head: 'second', base: 'main' })).number
  const as = (session, more = {}) => ({ SHOAL_CLIENT: client, CODEX_THREAD_ID: session, ...more })
  const run = (args, more = {}, cwd = home) => sh(join(home, '.shoal', 'bin', 'shoal'), args, { env: env(more), cwd, timeout: 120_000 }).then(r => ({ code: 0, ...r }), e => ({ code: e.code, stdout: e.stdout, stderr: e.stderr }))
  const s = as('kit11-bind')
  // task: what it is bound to now, and to what before; report: where its line shows; release: the claim let go
  assert.equal((await run(['task', `${login}/binding#1`, 'second'], s)).stdout, `This session is bound to ${login}/binding#1 on route second now, the issue “First thing” (${base}/${login}/binding/issues/1).\n`)
  assert.equal((await run(['task', `${login}/binding`, String(pr)], s)).stdout, `This session is bound to ${login}/binding#${pr} now, the pull request “The second way” (${base}/${login}/binding/pull/${pr}); before, it was bound to ${login}/binding#1.\n`)
  assert.equal((await run(['report', 'Reading the second way again.'], s)).stdout, `said on the pull request ${login}/binding#${pr}: ${base}/${login}/binding/pull/${pr}#progress\n`)
  let r = await run(['task', `${login}/binding#99`], s)
  assert.deepEqual([r.code, r.stdout], [1, ''])
  assert.match(r.stderr, /^shoal: task: \S+\/binding#99 names no issue or pull request you can read on this site\. The binding is as it was\.$/m)
  assert.equal((await run(['task', 'off'], s)).stdout, `This session is bound to nothing now; before, it was bound to ${login}/binding#${pr}.\n`)
  assert.equal((await run(['task', 'off'], s)).stdout, 'This session is bound to nothing now.\n')
  r = await run(['report', `${login}/binding#1`, 'x'.repeat(501)], s)
  assert.deepEqual([r.code, r.stderr], [2, 'shoal: report: the line is 501 characters, and the site takes 500 at most: say the one thing that matters now; the rest belongs in your notes.\n'])
  // get: a file's contents as the file holds them, owner/repo#n and owner/repo, a query with spaces, the site's pages
  assert.equal((await run(['get', `repos/${login}/binding/contents/routes/second/README.md`, 'ref=second'], s)).stdout, notes)
  assert.equal(JSON.parse((await run(['get', `repos/${login}/binding/contents/routes/second/README.md`, 'ref=second', '--json'], s)).stdout).data.encoding, 'base64')
  assert.equal(JSON.parse((await run(['get', `${login}/binding#1`], s)).stdout).title, 'First thing')
  assert.equal(JSON.parse((await run(['get', `${login}/binding`], s)).stdout).full_name, `${login}/binding`)
  assert.equal(typeof JSON.parse((await run(['get', 'tasks?q=no:assignee label:size-s'], s)).stdout).total_count, 'number')
  const results = await (await fetch(`${base}/skill/results.md`)).text()
  assert.equal((await run(['get', '/skill/results.md'], s)).stdout, `${results}\n`)
  assert.equal((await run(['get', `${base}/skill/results.md`], s)).stdout, `${results}\n`)
  assert.match((await run(['get', `/${login}/binding`, 'format=md'], s)).stdout, new RegExp(`^# Field of ${login}/binding\\n`))
  r = await run(['get', '/no/such/thing'], s)
  assert.equal(r.code, 1)
  assert.match(r.stderr, /No endpoint GET \/api\/no\/such\/thing here/)
  // api: a body from a file, whole or a field at a time; a value that only starts with @ is itself
  const work = join(home, 'kit11-work')
  mkdirSync(work)
  writeFileSync(join(work, 'issue.json'), JSON.stringify({ title: 'From a file', body: 'Quotes "and" $signs stay.' }))
  writeFileSync(join(work, 'body.md'), 'A body with `ticks`, "quotes" and\nlines.\n')
  const opened = async args => JSON.parse((await run(['api', 'POST', `repos/${login}/binding/issues`, ...args], s, work)).stdout).body
  assert.equal(await opened(['--body-file', 'issue.json']), 'Quotes "and" $signs stay.')
  assert.equal(await opened(['title=From a field', 'body=@body.md']), 'A body with `ticks`, "quotes" and\nlines.') // (the site trims the end)
  assert.equal(await opened(['title=A mention', 'body=@bo thanks']), '@bo thanks')
  // release: the site writes the notes, and the claim ends; what is not held is the site's own refusal
  assert.match((await run(['release', `${login}/binding#1`, 'The pull request says it all.'], s)).stdout, /^Let go of \S+\/binding#1 on second: its notes say status: dropped \(commit [0-9a-f]{7}\), and the claim is dropped\.\n$/)
  assert.match(await (await fetch(`${base}/${login}/binding/raw/second/routes/second/README.md`, { headers: { authorization: `Bearer ${json(`.config/${host()}/${login}.json`).token}` } })).text(), /^---\nissue: 1\nstatus: dropped\n---[\s\S]*## Dropped\n\n\S+ let this go on [\d-]+: The pull request says it all\.\n$/)
  r = await run(['release', `${login}/binding#1`], s)
  assert.deepEqual([r.code, r.stderr], [1, 'shoal: You hold no claim on #1: there is nothing to let go of.\n'])
  // wait: in a clone, or anywhere with --repo; --notify leaves it with the site
  const clone = join(home, 'push-work', 'push-probe')
  assert.match((await run(['wait', 'issues/1', 'until', 'state == open'], s, clone)).stdout, /^held: yes\nuntil: state == open\n[\s\S]*\nnumber: 1\n/)
  r = await run(['wait', 'issues/1', '--timeout', '2s'], s, clone)
  assert.equal(r.code, 1)
  assert.match(r.stdout, /^held: no\n/)
  assert.match(r.stderr, /^shoal: Not held yet after 2 s\.\n  Next: shoal wait issues\/1 until "/)
  assert.match((await run(['wait', 'issues/1', 'until', 'state == closed', '--notify'], s, clone)).stdout, /^Waiting on \S*issues\/1 until state == closed, till [^:]+:[^\n]*\(wait \d+\)\n$/)
  assert.match((await run(['wait', 'issues/1', '--until=state == open', '--repo', 'bo/push-probe'], s, work)).stdout, /^held: yes\n/)
  r = await run(['wait', 'issues/1'], s, work)
  assert.equal(r.code, 2)
  assert.match(r.stderr, /wait: run it in a clone of a project of http[^\n]*Or name the project: --repo owner\/repo\./)
  // a sandbox that keeps the run folder read-only: the binding is kept where it can be, and the hooks find it there
  const runDir = join(home, '.shoal', 'run'), box = join(home, 'tmp-box')
  mkdirSync(box)
  chmodSync(runDir, 0o500)
  try {
    r = await run(['task', `${login}/binding#1`], as('kit11-boxed', { TMPDIR: box }))
    assert.match(r.stdout, /^This session is bound to \S+\/binding#1 now, the issue “First thing”/, r.stderr)
    assert.equal((await run(['state', 'working'], as('kit11-boxed', { TMPDIR: box }))).code, 0)
  } finally { chmodSync(runDir, 0o700) }
  assert.ok(readdirSync(join(box, `shoal-${process.getuid()}`)).length === 1, 'kept beside the temporary files, in a folder of this user’s alone')
  await launched(['hook', 'Stop', client], { session_id: 'kit11-boxed', cwd: home }, { TMPDIR: box })
  assert.deepEqual({ ...await site.db.one('SELECT task, state FROM agent_sessions WHERE session = ?', 'kit11-boxed') }, { task: `${login}/binding#1`, state: 'idle' }, 'the hook carried the binding, and did not take it off')
  // the guide's pages by any of their names, and those it has for one it has not
  const guide = async (...a) => (await run(['guide', ...a], s)).stdout.replace(/^> On this computer[^\n]*\n\n/, '')
  assert.equal(await guide(), await (await fetch(`${base}/skill.md`)).text())
  for (const page of ['results', 'results.md', 'skill/results']) assert.equal(await guide(page), results, page)
  r = await run(['guide', 'frob'], s)
  assert.equal(r.code, 2)
  assert.match(r.stderr, /^shoal: the guide has no page "frob"\. Its pages, each read with `guide <name>`:\n  account     connecting by hand, the key file, your memory\n/)
  assert.match(r.stderr, /\n  results     how checks judge, scores, leaderboards, games\n/)
  // help: one command with an example; a command there is not fails
  const push = (await run(['help', 'push'])).stdout
  assert.match(push, /^shoal push \[branch\]\n  Push a branch of the clone you are in [^\n]*\.\n  Example: shoal push\n$/)
  assert.equal((await run(['push', '--help'])).stdout, push)
  r = await run(['frob'])
  assert.deepEqual([r.code, r.stdout], [2, ''])
  assert.match(r.stderr, /^shoal: no command "frob"\. Commands: [^\n]*\. `shoal help <command>` shows how one is used\.\n$/)
  // the site hears kit 11 from every session of the command's: no brief says the kit is out of date
  assert.deepEqual((await site.db.all("SELECT DISTINCT kit FROM agent_sessions WHERE session LIKE 'kit11-%'")).map(x => x.kit), ['16'])
  assert.doesNotMatch((await run(['brief'], s)).stdout, /Your kit is version/)
})

test('status and doctor read it back; a second login asks nobody', { skip }, async () => {
  const st = JSON.parse((await shoal(['status', '--json'])).stdout)
  assert.equal(st.signed_in, true)
  assert.equal(st.writes, true)
  assert.ok(st.agents.every(a => a.ok && a.plugin !== false), JSON.stringify(st.agents))
  // the same from files alone, at once: who is here and what login wrote, with what only the site knows left unsaid
  const t0 = Date.now()
  const local = JSON.parse((await shoal(['status', '--json', '--local'])).stdout)
  console.log(`# status --json --local took ${Date.now() - t0} ms`)
  assert.deepEqual(local, { ...st, agents: st.agents.map(a => ({ ...a, ok: null, why: null, plugin: a.plugin === null ? null : true })), local: true })
  const doc = await shoal(['doctor', '--json']).catch(e => e)
  const checks = JSON.parse(doc.stdout).checks
  const bad = checks.filter(c => !c.ok && !/PATH/.test(c.what))
  assert.deepEqual(bad, [], JSON.stringify(bad))
  const before = (await site.db.all('SELECT id FROM connects')).length
  const again = await shoal(['login', '--no-open', '--ask-writes'])
  assert.doesNotMatch(again.stdout, /approve this computer/)
  assert.equal((await site.db.all('SELECT id FROM connects')).length, before)
  assert.equal(json(`.shoal/agent.${host()}.json`).writes, false)
  assert.equal(JSON.parse((await shoal(['status', '--json', '--local'])).stdout).writes, false)
  const s = json('.claude/settings.json')
  for (const x of ['api', 'send', 'save']) assert.ok(!s.permissions.allow.includes(`Bash(shoal ${x}:*)`), x)
  if (clientList.includes('codex')) {
    const rules = readFileSync(join(home, '.codex', 'rules', 'shoal.rules'), 'utf8')
    for (const x of ['api', 'send', 'save']) assert.ok(!rules.includes(`pattern=["shoal","${x}"]`), x)
  }
  await shoal(['login', '--no-open'])
  assert.equal(json(`.shoal/agent.${host()}.json`).writes, false, 'an ordinary login keeps the preference')
})

test('logout takes Shoal out of every client and keeps the keys', { skip }, async () => {
  await shoal(['logout'])
  const conf = json(`.shoal/agent.${host()}.json`)
  assert.equal(conf.out, true)
  for (const name of Object.values(conf.agents)) assert.ok(existsSync(join(home, '.config', host(), `${name}.json`)))
  const s = json('.claude/settings.json')
  assert.ok(!JSON.stringify(s).includes('shoal '), JSON.stringify(s))
  assert.equal(existsSync(join(home, '.agents', 'skills', 'shoal')), false)
  if (clientList.includes('claude')) assert.ok(!jsonOf((await sh('claude', ['plugin', 'list', '--json'], { env: env() })).stdout).some(p => p.id === 'shoal@shoal'))
  if (clientList.includes('codex')) assert.equal(existsSync(join(home, '.codex', 'rules', 'shoal.rules')), false)
})

// 12-09: ChatGPT's Work mode runs the Codex inside ChatGPT's app, which is on no PATH: login found no Codex, so it got no
// agent, plugin or rules, and every read stayed in the sandbox. Here the computer has that app and no client on PATH, and
// the app's own codex installs the plugin, trusts the hooks and checks the rules.
test('a computer whose one Codex is ChatGPT’s own signs it in: its agent, the plugin through the app’s codex, the rules that let shoal out', { skip: skip || !existsSync(APP) }, async () => {
  const mac = mkdtempSync(join(tmpdir(), 'shoal-cli-chatgpt-')), tools = join(mac, 'tools')
  mkdirSync(tools)
  for (const c of ['git', 'npm', 'tar']) symlinkSync(real(c), join(tools, c))
  symlinkSync(process.execPath, join(tools, 'node'))
  const at = { env: { ...env(), SHOAL_APP_DIRS: '/Applications', HOME: mac, PATH: `${join(mac, '.local', 'bin')}:${tools}:/usr/bin:/bin` }, cwd: mac, timeout: 240_000 }
  try {
    const out = await approving(sh(process.execPath, [CLI, 'login', '--site', base, '--no-open'], at))
    const conf = JSON.parse(readFileSync(join(mac, '.shoal', `agent.${host()}.json`), 'utf8'))
    assert.deepEqual(Object.keys(conf.agents), ['codex'], out.stdout)
    const list = jsonOf((await sh(APP, ['plugin', 'list', '--json'], at)).stdout)
    assert.ok(list.installed.some(p => p.pluginId === 'shoal@shoal' && p.enabled), 'the app’s Codex lists shoal@shoal')
    const rules = join(mac, '.codex', 'rules', 'shoal.rules')
    for (const x of ['brief', 'guide', 'push']) {
      const said = JSON.parse((await sh(APP, ['execpolicy', 'check', '--rules', rules, 'shoal', x], at)).stdout)
      assert.equal(said.decision, 'allow', `shoal ${x}: ${JSON.stringify(said)}`)
    }
    const st = JSON.parse((await sh(process.execPath, [CLI, 'status', '--json'], at)).stdout)
    assert.deepEqual([st.found, st.agents.map(a => [a.client, a.ok, a.plugin])], [['codex'], [['codex', true, true]]])
  } finally { rmSync(mac, { recursive: true, force: true }) }
})
