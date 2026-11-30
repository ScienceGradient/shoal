// The whole line against a real local Shoal site, in a home folder of its own: `shoal login` with one approval, the
// plugin installed by the clients' own plugin commands (the real Claude Code, Codex and Copilot CLI found on this
// computer; their configs live in this test's home), hooks reporting a session's state to the site, the earlier kit's
// hooks taken out, status, doctor, a second login that asks nobody, and logout. No model is called.
//
// SHOAL_SITE_REPO names a Shoal site checkout (it has src/server.ts); without one the test is skipped.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const SITE_REPO = process.env.SHOAL_SITE_REPO || ''
const skip = !SITE_REPO || !existsSync(join(SITE_REPO, 'src', 'server.ts'))
const CLI = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const sh = promisify(execFile)

let server, base = '', site, bo, data
const home =mkdtempSync(join(tmpdir(), 'shoal-cli-home-'))
const bin = join(home, 'clients')
const env = (more = {}) => ({ HOME: home, PATH: `${join(home, '.local', 'bin')}:${bin}:/usr/bin:/bin`, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', TERM: 'dumb', SHOAL_NO_LINK_HANDLER: '1', ...more })
const shoal = (args, more = {}, cwd = home) => sh(process.execPath, [CLI, ...args], { env: env(more), cwd, timeout: 240_000 })
const launched = (args, input, more = {}, cwd = home) => new Promise(done => {
  const p = spawn(join(home, '.shoal', 'bin', 'shoal'), args, { env: env(more), cwd })
  let out = '', err = ''
  p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { err += b })
  p.on('close', code => done({ out: out.trim(), err: err.trim(), code }))
  p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input))
})
const json = f => JSON.parse(readFileSync(join(home, f), 'utf8'))
const real = c => { try { return realpathOf(c) } catch { return null } }
function realpathOf(c) {
  for (const d of (process.env.PATH || '').split(':')) { const p = join(d, c); if (existsSync(p)) return p }
  throw new Error(c)
}
const clientList = ['claude', 'codex', 'copilot'].filter(real)
const jsonOf = out => JSON.parse(out.slice(out.search(/[[{]/)))

before(async () => {
  if (skip) return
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
after(() => { server?.close(); for (const d of [home, data]) if (d) rmSync(d, { recursive: true, force: true }) })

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
  assert.ok(existsSync(join(home, '.shoal', 'cli', '0.2.0', 'bin', 'shoal.js')))
  assert.ok(lstatSync(join(home, '.local', 'bin', 'shoal')).isSymbolicLink())
  assert.equal(readlinkSync(join(home, '.local', 'bin', 'shoal')), join(home, '.shoal', 'bin', 'shoal'))
  // the person's settings are as they were, without the earlier kit's hooks; with the leave to read
  const s = json('.claude/settings.json')
  assert.equal(s.model, 'opus')
  assert.deepEqual(s.hooks, { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] })
  assert.ok(s.permissions.allow.includes('Bash(npm test:*)') && s.permissions.allow.includes('Bash(shoal brief:*)') && !s.permissions.allow.includes('Bash(shoal api:*)'))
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
    assert.match(readFileSync(join(home, '.codex', 'rules', 'shoal.rules'), 'utf8'), /pattern=\["shoal","brief"\]/)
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
  assert.deepEqual(await state(), { state: 'working', reason: null, kit: '10', client })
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
  assert.equal(String(said.stdout).trim(), `reported on ${base}/bo/push-probe/issues/1`, said.stderr)
  const rows = await site.db.all('SELECT n.issue, n.session, n.text, d.files FROM task_notes n LEFT JOIN task_note_details d ON d.note_id = n.id')
  assert.deepEqual(rows.map(r => [r.issue, r.session, r.text, JSON.parse(r.files)]), [[1, 'cli-report', 'It asks for a probe; I push one; the claim shows it worked.', ['routes/probe-one/README.md']]])
  const no = await say(['report', 'bo/push-probe#99', 'a line'])
  assert.equal(no.code, 1)
  assert.equal(String(no.stderr).trim(), 'Issue not found.')
})

// What the site would have a person say to their agent for a hand-over in bo/push-probe, asked the way the command
// asks it (as the agent, by a command): {status, words} or {status, message}. A site older than the route answers 404.
async function handoff(login, q) {
  const { token } = json(`.config/${host()}/${login}.json`)
  const r = await fetch(`${base}/api/repos/bo/push-probe/handoff?${new URLSearchParams(q)}`, { headers: { authorization: `Bearer ${token}`, 'user-agent': 'shoal-cli/e2e' } })
  return { status: r.status, ...await r.json().catch(() => ({})) }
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
  if (said.status === 200) assert.equal(o.prompt, said.words)
  else assert.match(o.prompt, /^Take bo\/push-probe#2 on Shoal\. /)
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
  if (typeof lead === 'string') assert.equal(OWN_LEAD, lead, 'the lead above a person’s own words is the site’s, word for word')
  const repo = await site.core.repoByName('bo', 'push-probe')
  const pr = await site.core.createPull(bo, repo, { title: 'Probe one', body: 'A line of notes.', head: 'probe-one', base: 'main' })
  const say = '先别动手：告诉我你怎么看'
  const run = args => shoal(['run', ...args, '--print']).then(r => JSON.parse(r.stdout), e => ({ refused: String(e.stderr).trim() }))
  // each kind as the route answers it: its words, its refusal, or (an older site) the command's own words
  const same = async (args, q, own) => {
    const [o, said] = [await run(args), await handoff(login, q)]
    if (said.status === 200) assert.equal(o.prompt, said.words)
    else if (said.status === 404) assert.ok(o.prompt.startsWith(q.say ? `${OWN_LEAD}\n“${q.say}”\n\n${own}` : own), o.prompt)
    else assert.equal(o.refused, said.message)
    if (said.status !== 200) t.diagnostic(`${q.kind}: the site answered ${said.status}${said.message ? ` (${said.message})` : ''}`)
    return o
  }
  const reviewed = () => same([`bo/push-probe#${pr.number}`, '--kind', 'review', '--say', say], { kind: 'review', issue: pr.number, say }, `Review pull request bo/push-probe#${pr.number} on Shoal for me. `)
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
  const propose = await same(['bo/push-probe', '--kind', 'propose', '--say', say], { kind: 'propose', say }, 'Look at bo/push-probe on Shoal and open one issue ')
  if (!propose.refused) assert.deepEqual({ ...propose, prompt: 0, args: 0 }, { client, login, program: propose.program, args: 0, cwd: join(home, 'Shoal', 'bo-push-probe'), env: { SHOAL_CLIENT: client }, task: 'bo/push-probe', page: `${base}/bo/push-probe`, prompt: 0, kind: 'propose', say })
  const link = JSON.parse((await shoal(['open-url', `shoal://v1/send?site=${encodeURIComponent(base)}&repo=bo/push-probe&kind=propose&say=${encodeURIComponent(say)}`, '--print'])).stdout)
  assert.deepEqual(link, { ok: true, kind: 'propose', say, site: base, task: 'bo/push-probe', repo: 'bo/push-probe', issue: null, client, login, folder: join(home, 'Shoal', 'bo-push-probe'), page: `${base}/bo/push-probe` })
})

test('status and doctor read it back; a second login asks nobody', { skip }, async () => {
  const st = JSON.parse((await shoal(['status', '--json'])).stdout)
  assert.equal(st.signed_in, true)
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
  const again = await shoal(['login', '--no-open'])
  assert.doesNotMatch(again.stdout, /approve this computer/)
  assert.equal((await site.db.all('SELECT id FROM connects')).length, before)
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
