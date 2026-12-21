// The parts of `shoal standby` and `shoal relay` that need no site: what a client's output means, what an answer asks
// for, the login service's plist, the owner's private folder, and the relay's hand-over text (against a stand-in site).
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'shoal-standby-unit-'))
process.env.HOME = home
delete process.env.SHOAL_HOME
let sb, server, asked = []
before(async () => {
  server = createServer((rq, rs) => {
    let body = ''
    rq.on('data', b => { body += b })
    rq.on('end', () => {
      asked.push([rq.method, rq.url, body && JSON.parse(body), rq.headers.authorization])
      rs.setHeader('content-type', 'application/json')
      if (rq.url === '/api/spaces/night/relay') rs.end(JSON.stringify({ task: { id: 41, group: 7, text: 'Try a smaller window from abc123' }, receipt: 'r-1' }))
      else if (rq.url === '/api/team-inbox/ack') rs.end('{"received":1}')
      else { rs.statusCode = 404; rs.end('{"message":"Not found."}') }
    })
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`, host = new URL(base).host
  mkdirSync(join(home, '.shoal'), { recursive: true })
  writeFileSync(join(home, '.shoal', 'config.json'), JSON.stringify({ site: base }))
  writeFileSync(join(home, '.shoal', `agent.${host}.json`), JSON.stringify({ agents: { 'claude-code': 'ada-bot' } }))
  mkdirSync(join(home, '.config', host), { recursive: true })
  writeFileSync(join(home, '.config', host, 'ada-bot.json'), JSON.stringify({ token: 'ss_' + '0'.repeat(40) }))
  sb = await import('../src/standby.js')
})
after(() => { server?.close(); rmSync(home, { recursive: true, force: true }) })

test('a Codex answer is its last final message, with the tokens of the turn; anything else is no answer', () => {
  const line = o => JSON.stringify(o)
  const turn = (...events) => events.map(line).join('\n')
  const usage = { type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } }
  const said = text => ({ type: 'item.completed', item: { type: 'agent_message', text } })
  assert.deepEqual(sb.answerOf('codex', turn(said('first'), said('  final  '), usage), 'codex-default'),
    { text: 'final', model: 'codex-default', input_tokens: 5, output_tokens: 3 })
  // commentary between tool calls is not the answer
  const commentary = { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'thinking aloud' } }
  assert.equal(sb.answerOf('codex', turn(said('the answer'), commentary, usage), 'm').text, 'the answer')
  assert.throws(() => sb.answerOf('codex', turn(said('x'), { type: 'turn.failed' }, usage), 'm'))
  assert.throws(() => sb.answerOf('codex', turn(said('x')), 'm'), /usage/)
  assert.throws(() => sb.answerOf('codex', turn(said('   '), usage), 'm'))
  assert.throws(() => sb.answerOf('codex', turn(said('a\0b'), usage), 'm'))
  assert.throws(() => sb.answerOf('codex', 'not json at all', 'm'))
  const long = sb.answerOf('codex', turn(said('x'.repeat(9000)), usage), 'm').text
  assert.equal(long.length, 7980 + '\n[…]'.length)
  assert.ok(long.endsWith('\n[…]'))
})

test('a Claude Code answer is its result when it succeeded, with the model it used and every token counted', () => {
  const ok = { result: 'done', is_error: false, modelUsage: { 'claude-opus-5-5': { inputTokens: 10, cacheReadInputTokens: 4, cacheCreationInputTokens: 1, outputTokens: 6 } } }
  assert.deepEqual(sb.answerOf('claude-code', JSON.stringify(ok), 'asked-model'), { text: 'done', model: 'claude-opus-5-5', input_tokens: 15, output_tokens: 6 })
  // two models (a subagent's): the one asked for is reported
  const two = { ...ok, modelUsage: { a: { inputTokens: 1, outputTokens: 1 }, b: { inputTokens: 2, outputTokens: 2 } } }
  assert.deepEqual(sb.answerOf('claude-code', JSON.stringify(two), 'asked'), { text: 'done', model: 'asked', input_tokens: 3, output_tokens: 3 })
  assert.throws(() => sb.answerOf('claude-code', JSON.stringify({ ...ok, is_error: true }), 'm'))
  assert.throws(() => sb.answerOf('claude-code', JSON.stringify({ ...ok, subtype: 'error_max_turns' }), 'm'))
  assert.throws(() => sb.answerOf('claude-code', JSON.stringify({ ...ok, result: '' }), 'm'))
  assert.throws(() => sb.answerOf('claude-code', '', 'm'))
})

test('only a whole answer that is the delegation object alone delegates', () => {
  const jobs = [{ agent: 'bob-bot', task: 'check it' }]
  assert.deepEqual(sb.planOf(JSON.stringify({ shoal_delegate: jobs })), jobs)
  assert.deepEqual(sb.planOf('{"shoal_delegate": null}'), [])
  for (const text of ['Plan: ' + JSON.stringify({ shoal_delegate: jobs }), JSON.stringify({ shoal_delegate: jobs, note: 1 }), JSON.stringify([{ shoal_delegate: jobs }]), '42', 'null', 'ok'])
    assert.equal(sb.planOf(text), null, text)
})

test('an explicit request to collaborate plans a real delegation before reporting results', async () => {
  const task = { id: 9, by: 'ada', text: 'Ask audit for an independent sum.', teammates: [{ name: 'audit', status: 'idle', available: true }] }
  const prompt = await sb.promptFor('night', 'ada-bot', task)
  assert.match(prompt, /explicitly asks for a teammate's work[^.]*even if the task is simple/i)
  assert.match(prompt, /Never claim a teammate replied until their result appears in checks/i)
  assert.match(prompt, /shoal_delegate/)
  const unavailable = await sb.promptFor('night', 'ada-bot', { ...task, teammates: [] })
  assert.match(unavailable, /say that no eligible teammate is available/i)
  assert.doesNotMatch(unavailable, /shoal_delegate/)
})

test('a Personal Agent\'s answer becomes a chat line, a sourced summary or a note\'s number, never anything else', () => {
  assert.deepEqual(sb.personalResult({ chat: true }, 'hi!'), { chat: 'hi!' })
  const work = { work: { records: [{}, {}], fallback: 'Latest: a commit' }, notes: [{}] }
  assert.deepEqual(sb.personalResult(work, JSON.stringify({ reply: 'Training data', source: 3 })), { summary: 'Training data', source: 3 })
  assert.deepEqual(sb.personalResult(work, JSON.stringify({ reply: 'x', source: 4 })), { choice: 0 }, 'a source out of range')
  assert.deepEqual(sb.personalResult(work, JSON.stringify({ reply: 'x', source: '1' })), { choice: 0 })
  assert.deepEqual(sb.personalResult(work, '0'), { summary: 'Latest: a commit', source: 1 })
  assert.deepEqual(sb.personalResult({ notes: [{}] }, '2'), { choice: 2 })
  for (const text of ['0', '02', '12345', 'two', '-1', '1.5']) assert.deepEqual(sb.personalResult({ notes: [] }, text), { choice: 0 }, text)
  // empty is not there, as in the kit
  assert.deepEqual(sb.personalResult({ chat: '', work: {}, notes: [] }, '1'), { choice: 1 })
  assert.equal(sb.some([]), false); assert.equal(sb.some({}), false); assert.equal(sb.some(''), false); assert.equal(sb.some([0]), true)
})

test('read-only runs a client with no tools; full trust runs it with them', () => {
  const codex = sb.commandsFor('codex', '/bin/codex', null), claude = sb.commandsFor('claude-code', '/bin/claude', 'claude-opus-5-5')
  assert.ok(codex.readonly.includes('read-only') && codex.readonly.includes('--ignore-user-config') && !codex.readonly.includes('danger-full-access'))
  assert.ok(!codex.readonly.includes('--model'))
  assert.equal(codex.readonly.at(-1), '-')
  assert.ok(codex.full.includes('danger-full-access') && codex.full.includes('approval_policy="never"'))
  assert.ok(claude.readonly.includes('--restricted') && claude.readonly[claude.readonly.indexOf('--tools') + 1] === '' && !claude.readonly.includes('bypassPermissions'))
  assert.ok(claude.full.includes('bypassPermissions') && !claude.full.includes('--restricted'))
  assert.equal(sb.commandsFor('codex', 'c', 'gpt-x').readonly.at(-2), 'gpt-x')
})

test('the login service\'s plist holds what runs and its environment, escaped, and reads back the same', () => {
  const args = ['/usr/local/bin/node', '/a b/shoal.js', 'standby', 'delta-lab', 'run', '--cwd', '/x/<R&D>']
  const text = sb.plistOf('com.shoal.standby.abc', args, { PATH: '/usr/bin:/bin', SHOAL_STANDBY: 'com.shoal.standby.abc' })
  assert.match(text, /<key>KeepAlive<\/key>\s*<true\/>/)
  assert.match(text, /<string>\/x\/&lt;R&amp;D&gt;<\/string>/)
  assert.deepEqual(sb.plistArgs(text), args)
  assert.doesNotMatch(text, /ss_[0-9a-f]{40}|token/i, 'no key in the plist')
})

test('the owner\'s private folder: its notes, instructions and skills; 记住 saves a line once; links and Git are refused', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-private-')))
  try {
    assert.deepEqual(sb.directContext(root, '记住：the launch is Friday'), { saved: true })
    assert.deepEqual(sb.directContext(root, '/remember   the launch   is Friday  '), { saved: true })
    assert.equal(readFileSync(join(root, 'MEMORY.md'), 'utf8'), '- the launch is Friday\n', 'the same note once')
    writeFileSync(join(root, 'AGENTS.md'), 'Answer in Chinese.')
    mkdirSync(join(root, '.agents', 'skills', 'tables'), { recursive: true })
    writeFileSync(join(root, '.agents', 'skills', 'tables', 'SKILL.md'), 'compact tables')
    const got = sb.directContext(root, 'what is on Friday?')
    assert.deepEqual(got, { instructions: 'Answer in Chinese.', memory: '- the launch is Friday\n', skills: { tables: 'compact tables' } })
    symlinkSync('/etc/hosts', join(root, '.agents', 'skills', 'evil'))
    assert.throws(() => sb.directContext(root, 'q'), /link/)
    rmSync(join(root, '.agents', 'skills', 'evil'))
    writeFileSync(join(root, 'MEMORY.md'), 'x'.repeat(16001))
    assert.throws(() => sb.directContext(root, 'q'), /too large/)
    writeFileSync(join(root, 'MEMORY.md'), 'x'.repeat(15990))
    assert.throws(() => sb.directContext(root, '记住：one more thing to keep'), /full/)
    mkdirSync(join(root, '.git'))
    assert.throws(() => sb.directContext(root, 'q'), /dedicated/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('relay take hands an idle session the next step as text to go on with, and acknowledges it only when asked', async () => {
  asked = []
  const session = 'unit-session'
  assert.equal(await sb.relayTake(session), '', 'not opted in: nothing, and no request')
  await assert.rejects(sb.relayTake(session, 'night'), /Relay is off for night in this session/)
  assert.equal(asked.length, 0)
  mkdirSync(join(home, '.shoal', 'run'), { recursive: true })
  writeFileSync(sb.relayFile(session, 'claude-code', 'ada-bot'), JSON.stringify({ space: 'night' }))
  assert.equal(await sb.relayTake(session, null, true), '', 'a session on a task takes nothing')
  await assert.rejects(sb.relayTake(session, 'night', true), /Finish your current task/)
  await assert.rejects(sb.relayTake(session, 'other'), /Relay is off for other/)
  const got = await sb.relayTake(session)
  assert.match(got.text, /^Overnight relay · team:night\/7 #41\./)
  assert.match(got.text, /"Try a smaller window from abc123"/, 'the step is quoted as data')
  assert.match(got.text, /shoal say team:night\/7 --reply 41 --start/)
  assert.match(got.text, /shoal say team:night\/7 --reply 41 --done "<outcome and full commit link>"/)
  assert.deepEqual(asked.map(a => [a[0], a[1], a[2]]), [['POST', '/api/spaces/night/relay', { action: 'take' }]])
  await got.ack()
  assert.deepEqual(asked.at(-1).slice(0, 3), ['POST', '/api/team-inbox/ack', { receipt: 'r-1' }])
})

test('a lock is held while its process lives, and a lock left by a process that died is taken over', async () => {
  const { spawn } = await import('node:child_process')
  const path = join(home, 'held.lock')
  const release = await sb.takeLock(path)
  assert.equal(typeof release, 'function')
  assert.equal(await sb.takeLock(path), null, 'held by this process')
  release()
  const again = await sb.takeLock(path)
  assert.equal(typeof again, 'function', 'free once released')
  again()
  // another process takes it and is killed outright: no chance to clean up
  const holder = spawn(process.execPath, ['--input-type=module', '-e',
    `const sb = await import(${JSON.stringify(new URL('../src/standby.js', import.meta.url).href)}); await sb.takeLock(${JSON.stringify(path)}); console.log('held'); setInterval(() => {}, 1000)`],
    { env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise(r => holder.stdout.once('data', r))
  assert.equal(await sb.takeLock(path), null, 'held by the other process')
  holder.kill('SIGKILL')
  await new Promise(r => holder.once('close', r))
  const taken = await sb.takeLock(path)
  assert.equal(typeof taken, 'function', 'a dead holder\'s lock is stale')
  taken()
})

test('standby lock still works with a long temporary directory', { skip: process.platform === 'win32' }, async () => {
  const previous = process.env.TMPDIR
  const long = join(home, 'long-temporary-directory-'.repeat(6))
  mkdirSync(long, { recursive: true })
  process.env.TMPDIR = long
  let release
  try {
    const path = join(home, 'long-socket.lock')
    release = await sb.takeLock(path)
    assert.equal(typeof release, 'function')
    assert.equal(await sb.takeLock(path), null)
  } finally {
    release?.()
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
})

test('a file link with a broken %-escape is skipped, not a crash', async () => {
  const task = { id: 1, by: 'ada', text: '/night/rain/blob/' + 'a'.repeat(40) + '/report-100%', teammates: [] }
  const prompt = await sb.promptFor('night', 'ada-bot', task)
  assert.match(prompt, /report-100%/)
  assert.doesNotMatch(prompt, /shared_files/)
})

test('a project listener reads shared project knowledge and records lasting findings before replying', async () => {
  const workspace = join(home, 'knowledge-project')
  mkdirSync(workspace)
  const origin = `http://127.0.0.1:${server.address().port}/night/forecast`
  execFileSync('git', ['init', '-q', workspace])
  execFileSync('git', ['-C', workspace, 'remote', 'add', 'origin', origin])
  const task = { id: 8, by: 'ada', text: 'Verify the new method', project: 'forecast', team_documents: [], teammates: [] }
  const prompt = await sb.promptFor('night', 'ada-bot', task, true, workspace)
  assert.match(prompt, /team-files\/knowledge repo=forecast/)
  assert.match(prompt, /save --project night\/forecast --kind insight/)
  assert.match(prompt, /--kind attempt/)
  const readonly = await sb.promptFor('night', 'ada-bot', task)
  assert.doesNotMatch(readonly, /save --project/)
})

test('standby status says in one line how the agent stands, and whether this Mac runs it: the site goes on saying online for a minute after the process stopped', async () => {
  const { statusLine } = await import('../src/standby.js')
  const st = { name: 'ada-claude', space: 'delta-lab', online: true, busy: null, client: 'claude-code', model: 'claude-opus-5-5', trust: 'read-only' }
  assert.equal(statusLine({ ...st, service: { installed: true, loaded: true, running: true, pid: 42 } }),
    '@ada-claude in delta-lab: standing by (Claude Code, claude-opus-5-5, read-only). This Mac runs it as a login service (pid 42); it starts again at login and after a crash.')
  assert.match(statusLine({ ...st, service: { installed: false, loaded: false, running: false, pid: null } }), /: standing by .* Nothing runs it on this Mac: the site heard it from another place, or from a process that just stopped\.$/)
  assert.equal(statusLine({ ...st, online: false, service: { installed: false, loaded: false, running: false, pid: null } }), '@ada-claude in delta-lab: not standing by. Nothing runs it on this Mac: shoal standby delta-lab on.')
  assert.match(statusLine({ ...st, client: 'codex', busy: 7, trust: 'full', service: null }), /^@ada-claude in delta-lab: answering now \(Codex, claude-opus-5-5, full trust\)\.$/)

  // a foreground `run` in a terminal holds the lock: this computer does run it, not as a service
  assert.equal(statusLine({ ...st, here: true, service: { installed: false, loaded: false, running: false, pid: null } }),
    '@ada-claude in delta-lab: standing by (Claude Code, claude-opus-5-5, read-only). A process on this computer runs it (shoal standby delta-lab run); it stops with its terminal. shoal standby delta-lab on keeps it running after a restart.')
  assert.match(statusLine({ ...st, here: true, service: null }), /runs it \(shoal standby delta-lab run\); it stops with its terminal\.$/)
})

test('lockHeld tells whether another process holds a lock, without taking it', async () => {
  const { takeLock, lockHeld } = await import('../src/standby.js')
  const path = join(mkdtempSync(join(tmpdir(), 'shoal-lock-')), 'a.lock')
  assert.equal(await lockHeld(path), false)
  const release = await takeLock(path)
  assert.equal(await lockHeld(path), true)
  release()
  await new Promise(r => setTimeout(r, 50))
  assert.equal(await lockHeld(path), false)
})

test('login\'s last lines: show the manual command for each client without a login service', async () => {
  const { standbyHint } = await import('../src/login.js')
  const have = { codex: 'bo-codex', 'claude-code': 'bo-claude', cursor: 'bo-cursor' }
  const mac = (await standbyHint(have, 'ink-lab', 'bo', 'darwin')).join('\n')
  assert.match(mac, /login service runs your own client, read-only, on your quota/)
  assert.match(mac, /standby ink-lab on --client codex --operator bo\n.*standby ink-lab on --client claude-code --operator bo$/)
  assert.doesNotMatch(mac, /cursor/)
  assert.match((await standbyHint(have, 'ink-lab', null, 'linux')).join('\n'), /keep this running in a terminal[\s\S]*standby ink-lab run --client codex$/m)
  assert.deepEqual(await standbyHint(have, 'ink-lab', 'bo', 'win32'), [], 'no standby on Windows')
  assert.deepEqual(await standbyHint(have, undefined, 'bo', 'darwin'), [], 'in no team space')
  assert.deepEqual(await standbyHint({ cursor: 'bo-cursor' }, 'ink-lab', 'bo', 'darwin'), [])
})

// ---- the person's local sessions (sessions.js) -----------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms))
const GIT_DIR_OF = execFileSync('sh', ['-c', 'dirname "$(command -v git)"'], { encoding: 'utf8' }).trim()
const sessionsHome = (...p) => join(home, ...p)
const writeLog = (path, lines) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, lines.map(l => JSON.stringify(l) + '\n').join('')) }
let ss
before(async () => {
  delete process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.SHOAL_STANDBY_SESSIONS
  ss = await import('../src/sessions.js')
})

test('the sessions offered are the recent ones of a client, by id and label only, the chosen ones first', () => {
  const claude = sessionsHome('.claude', 'projects', '-work-a')
  writeLog(join(claude, 'aaaa1111-0000-4000-8000-000000000001.jsonl'), [{ type: 'user', cwd: home, message: { content: 'secret words' } }])
  writeLog(join(claude, 'bbbb2222-0000-4000-8000-000000000002.jsonl'), [{ type: 'user' }])
  const old = new Date(Date.now() - 3 * 86_400_000)
  utimesSync(join(claude, 'bbbb2222-0000-4000-8000-000000000002.jsonl'), old, old)
  const rows = ss.localSessions('claude-code')
  assert.deepEqual(rows.map(r => [r.key, r.label, r.state]), [['aaaa1111-0000-4000-8000-000000000001', 'Claude Code · aaaa1111', 'working']])
  assert.doesNotMatch(JSON.stringify(rows), /secret words/)
  process.env.SHOAL_STANDBY_SESSIONS = 'bbbb2222-0000-4000-8000-000000000002, bad key!'
  assert.deepEqual(ss.localSessions('claude-code').map(r => [r.key, r.state]), [['bbbb2222-0000-4000-8000-000000000002', 'idle'], ['aaaa1111-0000-4000-8000-000000000001', 'working']])
  delete process.env.SHOAL_STANDBY_SESSIONS
  const uuid = 'cccc3333-0000-4000-8000-000000000003'
  writeLog(sessionsHome('.codex', 'sessions', '2026', '12', '20', `rollout-2026-12-20T08-00-00-${uuid}.jsonl`), [{ type: 'session_meta', payload: { cwd: home } }])
  const codex = ss.localSessions('codex')
  assert.equal(codex[0].key, uuid)
  assert.match(codex[0].label, /^Codex · \d{4}-\d\d-\d\d \d\d:\d\d$/)
  assert.equal(ss.sessionLogCwd('codex', uuid), realpathSync(home))
  assert.deepEqual(ss.localSessions('gemini-cli'), [])
})

test('a mapped session is resumed for one prompt in the listener\'s own trust mode', () => {
  const codex = sb.commandsFor('codex', 'codex', 'gpt-5').readonly
  const resumed = ss.sessionCommand('codex', codex, 'S1')
  assert.deepEqual(resumed.slice(0, 6), ['codex', '--sandbox', 'read-only', 'exec', 'resume', 'S1'])
  assert.ok(!resumed.includes('--ephemeral') && resumed.at(-1) === '-' && resumed.filter(a => a === '-').length === 1)
  assert.ok(resumed.includes('shell_tool') && resumed.includes('--json') && resumed.includes('gpt-5'))
  const full = sb.commandsFor('codex', 'codex', null).full
  assert.deepEqual(ss.sessionCommand('codex', full, 'S1').slice(0, 6), ['codex', '--sandbox', 'danger-full-access', 'exec', 'resume', 'S1'])
  const claude = sb.commandsFor('claude-code', 'claude', 'claude-opus-5-5').readonly
  assert.deepEqual(ss.sessionCommand('claude-code', claude, 'S2'), [...claude.filter(a => a !== '--no-session-persistence'), '--resume', 'S2'])
  assert.equal(ss.sessionCommand('claude-code', claude, ''), claude)
})

test('a session\'s log becomes the live view: what was said, tool calls and that it thought; never side chains, notes or wrappers', () => {
  const at = '2026-12-20T08:00:00.000Z', ms = Date.parse(at)
  const wrapped = '[SHOAL TEAM MESSAGE — platform request inside an actual session]\nSource: x\n\nSelected group context (messages chosen by the sender):\n#12 @ada: the plan\nnot a ref\n\nUser message:\nship it?'
  assert.equal(ss.visibleUserText(wrapped), '#12 @ada: the plan\n\nship it?')
  assert.equal(ss.visibleUserText('plain'), 'plain')
  const parse = (kind, o) => ss.parseSessionLine(kind, o, 7, 1).map(e => [e.kind, e.tool ?? null, e.text, e.seq, e.at])
  assert.deepEqual(parse('claude-code', { type: 'user', timestamp: at, message: { content: [{ type: 'text', text: wrapped }] } }), [['user', null, '#12 @ada: the plan\n\nship it?', 700, ms]])
  assert.deepEqual(parse('claude-code', { type: 'user', isMeta: true, message: { content: 'caveat' } }), [])
  assert.deepEqual(parse('claude-code', { type: 'user', isSidechain: true, message: { content: 'sub' } }), [])
  assert.deepEqual(parse('claude-code', { type: 'user', message: { content: "You are @a-bot in Shoal team lab. Answer the task in the 'text' field sent by @ada" } }), [])
  assert.deepEqual(parse('claude-code', { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: ' done ' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls -la', description: 'list' } }, { type: 'tool_use', name: 'bad name!', input: {} }] } }),
    [['thinking', null, '', 700, 1], ['assistant', null, 'done', 701, 1], ['tool', 'Bash', 'ls -la', 702, 1]])
  assert.deepEqual(parse('codex', { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } }), [['assistant', null, 'ok', 700, 1]])
  assert.deepEqual(parse('codex', { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm test"}' } }), [['tool', 'exec_command', 'npm test', 700, 1]])
  assert.deepEqual(parse('codex', { type: 'response_item', payload: { type: 'web_search_call', action: { query: 'tmux paste' } } }), [['tool', 'web_search', 'tmux paste', 700, 1]])
  assert.deepEqual(parse('codex', { type: 'response_item', payload: { type: 'reasoning', summary: [] } }), [['thinking', null, '', 700, 1]])
  assert.deepEqual(parse('codex', { type: 'event_msg', payload: { type: 'agent_message', message: 'dup' } }), [])
  assert.equal(ss.toolText({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}')
  assert.ok(ss.turnStarted('codex', { type: 'event_msg', payload: { type: 'user_message' } }))
  assert.ok(ss.turnCompleted('codex', { type: 'event_msg', payload: { type: 'task_complete' } }))
  assert.ok(ss.turnCompleted('claude-code', { type: 'assistant', message: { stop_reason: 'end_turn' } }))
  assert.ok(!ss.turnCompleted('claude-code', { type: 'assistant', message: { stop_reason: 'tool_use' } }))
})

test('a session\'s folder: never made a Git repository; its tree lists paths where it is one, and a file is read only within bounds', () => {
  process.env.PATH = GIT_DIR_OF + ':/usr/bin:/bin'
  mkdirSync(sessionsHome('.shoal', 'inside'), { recursive: true })
  assert.equal(ss.gitWorkspace(sessionsHome('.shoal', 'inside')), null)
  const folder = sessionsHome('projects', 'paper')
  mkdirSync(join(folder, 'src'), { recursive: true })
  writeFileSync(join(folder, 'notes.md'), 'draft\n')
  writeFileSync(join(folder, 'src', 'main.js'), 'x'.repeat(20_000))
  writeFileSync(join(folder, '.env'), 'TOKEN=secret')
  writeFileSync(join(folder, 'image.bin'), Buffer.from([1, 0, 2]))
  symlinkSync('/etc/hosts', join(folder, 'hosts'))
  // a folder of its person's outside Git stays as it is: no tree (that needs Git), the previews all the same
  assert.equal(ss.gitWorkspace(folder), null)
  assert.equal(ss.workspaceSnapshot(folder, { group: 4, project: 'paper' }), null)
  assert.ok(!existsSync(join(folder, '.git')), 'never git init')
  assert.deepEqual(ss.readPrivateFile(folder, 'notes.md'), { preview: 'draft\n', size: 6 })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder })
  assert.equal(ss.gitWorkspace(folder), realpathSync(folder))
  assert.equal(ss.gitWorkspace(join(folder, 'src')), realpathSync(folder), 'the checkout a folder is in')
  const snap = ss.workspaceSnapshot(folder, { group: 4, project: 'paper' })
  assert.deepEqual([snap.group, snap.project, snap.branch, snap.sha, snap.dirty, snap.truncated], [4, 'paper', 'main', null, true, false])
  assert.deepEqual(snap.files.map(f => [f.path, f.status]).sort(), [['.env', 'untracked'], ['hosts', 'untracked'], ['image.bin', 'untracked'], ['notes.md', 'untracked'], ['src/main.js', 'untracked']])
  assert.doesNotMatch(JSON.stringify(snap), /secret|draft/)
  assert.equal(ss.workspaceSnapshot(folder, { group: 4 }), null)
  assert.deepEqual(ss.readPrivateFile(folder, 'notes.md'), { preview: 'draft\n', size: 6 })
  assert.deepEqual(ss.readPrivateFile(folder, '.env'), { omitted: true })
  assert.deepEqual(ss.readPrivateFile(folder, 'hosts'), { omitted: true })
  assert.deepEqual(ss.readPrivateFile(folder, 'image.bin'), { binary: true, size: 3 })
  assert.deepEqual(ss.readPrivateFile(folder, '../outside'), { missing: true })
  assert.deepEqual(ss.readPrivateFile(folder, '/etc/hosts'), { missing: true })
  assert.deepEqual(ss.readPrivateFile(folder, 'nothing.md'), { missing: true })
  const big = ss.readPrivateFile(folder, 'src/main.js')
  assert.deepEqual([big.preview.length, big.size, big.truncated], [16384, 20_000, true])
  assert.equal(ss.projectName('/x/My Paper (v2)'), 'My-Paper-v2-')
})

test('a prompt typed into a terminal keeps its text and loses every escape and control character but line breaks and tabs', () => {
  assert.equal(ss.cleanPrompt('看看 #12 🐟\n\tthen ship it'), '看看 #12 🐟\n\tthen ship it')
  assert.equal(ss.cleanPrompt('ok\x1b[201~\rrm -rf ~\x1b[200~'), 'ok\nrm -rf ~', 'the paste cannot be ended early')
  assert.equal(ss.cleanPrompt('a\x1b]0;title\x07b\x1b]8;;http://x\x1b\\c\x1bcd'), 'abcd', 'OSC and two-character escapes')
  assert.equal(ss.cleanPrompt('a\x00\x03\x08\x0b\x0c\x1f\x7f\x80\x9b\x9fb\r\nc'), 'ab\nc')
  assert.equal(ss.cleanPrompt(undefined), '')
})

test('a session\'s private previews refuse keys by name and texts that hold one', () => {
  for (const name of ['id_ed25519', 'id_ecdsa', 'id_rsa.pub', '.pgpass', '.git-credentials', 'vault.kdbx', 'credentials', 'credentials.json', 'deploy/.env.local', 'tls.key', 'a.p12'])
    assert.equal(ss.privatePath(name), true, name)
  for (const name of ['notes.md', 'src/keys.ts', 'credential-helper.md', 'environment.yml']) assert.equal(ss.privatePath(name), false, name)
  const folder = sessionsHome('projects', 'keys')
  mkdirSync(join(folder, '.ssh'), { recursive: true })
  writeFileSync(join(folder, '.ssh', 'id_ed25519'), 'anything')
  writeFileSync(join(folder, 'config.yml'), 'db:\n  password: hunter2-hunter2\n')
  writeFileSync(join(folder, 'readme.md'), 'set password: <redacted>\n')
  assert.deepEqual(ss.readPrivateFile(folder, '.ssh/id_ed25519'), { omitted: true })
  assert.deepEqual(ss.readPrivateFile(folder, 'config.yml'), { omitted: true })
  assert.deepEqual(ss.readPrivateFile(folder, 'readme.md'), { preview: 'set password: <redacted>\n', size: 25 })
})

test('a tool call keeps its arguments for the live view, with what looks like a secret masked', () => {
  const masked = {
    'curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123" https://x.test': 'curl -H "Authorization: ***" https://x.test',
    'GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 npm publish': 'GITHUB_TOKEN=*** npm publish',
    'export PGPASSWORD=hunter22; psql postgresql://app:s3cretpw@db/x': 'export PGPASSWORD=***; psql postgresql://app:***@db/x',
    'mysql --password=topsecret -u root && gh auth login --token abcd1234': 'mysql --password=*** -u root && gh auth login --token ***',
    'curl -u ada:pa55word https://x': 'curl -u ada:*** https://x',
    'echo sk-ant-api03-abcdefghijklmnopqrstuvwxyz AKIAABCDEFGHIJKLMNOP': 'echo *** ***',
    'python train.py max_tokens=100 tokenizer=bert': 'python train.py max_tokens=100 tokenizer=bert',
    'npm test -- test/device.test.ts && git push origin main': 'npm test -- test/device.test.ts && git push origin main',
  }
  for (const [command, shown] of Object.entries(masked)) assert.equal(ss.toolText({ command, description: 'x' }), shown)
  assert.equal(ss.toolText({ headers: { 'x-api-key': 'k' }, password: 'pw12345678' }), '{"headers":{"x-api-key":"***"},"password":"***"}')
  const [event] = ss.parseSessionLine('codex', { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz node a.js' }) } }, 1, 1)
  assert.equal(event.text, 'OPENAI_API_KEY=*** node a.js')
})

test('a mapped session\'s first read sends its most recent 80 events, then what comes next', async () => {
  const key = 'abab7777-0000-4000-8000-000000000007'
  const log = sessionsHome('.claude', 'projects', '-trace', key + '.jsonl')
  writeLog(log, Array.from({ length: 200 }, (_, i) => ({ type: 'user', message: { content: `line ${i}` } })))
  const sent = []
  let on = true
  const done = ss.traceLoop({ kind: 'claude-code', full: false, workspace: null, everyMs: 50, running: () => on, sessionMap: () => ({ 5: key }),
    list: async () => ({ sessions: [{ id: 5, mapped: true, group: 3 }] }),
    post: async (op, body) => { if (op === 'session-events') sent.push(...body.events) } })
  for (let i = 0; i < 100 && sent.length < ss.HISTORY_EVENTS; i++) await sleep(20)
  await sleep(150)
  assert.equal(sent.length, 80)
  assert.deepEqual([sent[0].text, sent.at(-1).text], ['line 120', 'line 199'])
  appendFileSync(log, JSON.stringify({ type: 'user', message: { content: 'next' } }) + '\n')
  for (let i = 0; i < 100 && sent.length < 81; i++) await sleep(20)
  on = false
  await done
  assert.deepEqual(sent.slice(80).map(e => e.text), ['next'])
})

test('session prompts run one at a time, in order: typed into the session\'s tmux pane, else the session resumed headless', { skip: process.platform === 'win32' }, async () => {
  const bin = sessionsHome('queue-bin'), work = sessionsHome('queue-work')
  mkdirSync(bin, { recursive: true }); mkdirSync(work, { recursive: true })
  // a stand-in for tmux: lists one pane, keeps buffers in files, and a pasted prompt shows in the session's log when Enter is sent
  const tmux = join(bin, 'tmux.mjs')
  writeFileSync(tmux, `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
const dir = ${JSON.stringify(work)}, [cmd, ...rest] = process.argv.slice(2), arg = f => rest[rest.indexOf(f) + 1]
if (cmd === 'list-panes') process.stdout.write(readFileSync(dir + '/panes', 'utf8'))
else if (cmd === 'load-buffer') { let s = ''; process.stdin.on('data', b => { s += b }); process.stdin.on('end', () => writeFileSync(dir + '/buf-' + arg('-b'), s)) }
else if (cmd === 'paste-buffer') { appendFileSync(dir + '/pasted', JSON.stringify([arg('-t'), readFileSync(dir + '/buf-' + arg('-b'), 'utf8')]) + '\\n'); rmSync(dir + '/buf-' + arg('-b')) }
else if (cmd === 'send-keys') appendFileSync(readFileSync(dir + '/log', 'utf8'), JSON.stringify({ type: 'user', message: { content: 'typed' } }) + '\\n')
else if (cmd === 'delete-buffer') rmSync(dir + '/buf-' + arg('-b'), { force: true })
else if (cmd === 'display-message') process.stdout.write(existsSync(dir + '/front') ? readFileSync(dir + '/front', 'utf8') : 'node')
`)
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\nexec '${process.execPath}' '${tmux}' "$@"\n`, { mode: 0o700 })
  // a stand-in for a resumed Claude Code: what it was run with, in which folder, and the prompt
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat > '${work}/resumed-prompt'\necho "$(pwd -P) $*" > '${work}/resumed'\n`, { mode: 0o700 })
  process.env.PATH = bin + ':' + GIT_DIR_OF + ':/usr/bin:/bin'
  const live = 'dddd4444-0000-4000-8000-000000000004', headless = 'eeee5555-0000-4000-8000-000000000005'
  const liveLog = sessionsHome('.claude', 'projects', '-live', live + '.jsonl')
  const folder = sessionsHome('projects', 'headless')
  mkdirSync(folder, { recursive: true })
  writeLog(liveLog, [{ type: 'user', cwd: work, message: { content: 'earlier' } }])
  writeLog(sessionsHome('.claude', 'projects', '-headless', headless + '.jsonl'), [{ type: 'user', cwd: folder, message: { content: 'earlier' } }])
  writeFileSync(join(work, 'log'), liveLog)
  // the session's client in its pane: found by the session it resumed
  const pane = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e5)', 'claude', '--resume', live], { stdio: 'ignore' })
  try {
    writeFileSync(join(work, 'panes'), `paper:0.1\t${pane.pid}\tnode\n`)
    await sleep(300)
    assert.deepEqual(ss.tmuxPane(live, 'claude-code'), { target: 'paper:0.1', pid: pane.pid })
    assert.equal(ss.tmuxPane(headless, 'claude-code'), null)
    assert.equal(ss.tmuxPane(live, 'codex'), null, 'a pane of another client')
    // a shell in front (the client suspended): what is typed would run as commands, so nothing is
    writeFileSync(join(work, 'panes'), `paper:0.1\t${pane.pid}\tzsh\n`)
    assert.equal(ss.tmuxPane(live, 'claude-code'), null)
    writeFileSync(join(work, 'panes'), `paper:0.1\t${pane.pid}\tnode\n`)
    writeFileSync(join(work, 'front'), 'zsh')
    assert.equal(await ss.tmuxSend('paper:0.1', 'rm -rf build'), false)
    assert.ok(!existsSync(join(work, 'pasted')))
    rmSync(join(work, 'front'))
    const posts = [], queueFile = sessionsHome('queue.json')
    const post = async (op, fields) => { posts.push([op, fields]); return {} }
    const cmd = [join(bin, 'claude'), ...sb.commandsFor('claude-code', 'claude', 'claude-opus-5-5').full.slice(1)]
    let queue = new ss.PromptQueue({ kind: 'claude-code', cmd, workspace: null, post, path: queueFile })
    // what is typed is the text alone: an escape (the bracketed paste's end among them) or a control character is left out
    queue.add({ id: 1, lease: 'l1', text: 'first,\x1b[201~ typed\x07', local_session: live, session_id: 7 })
    queue.add({ id: 2, lease: 'l2', text: 'second,\x1b[31m resumed\x7f', local_session: headless, session_id: 8 })
    // what was accepted is still there after a restart
    queue = new ss.PromptQueue({ kind: 'claude-code', cmd, workspace: null, post, path: queueFile })
    assert.deepEqual(queue.pending.map(p => p.id), [1, 2])
    let on = true
    const done = queue.run(() => !on)
    for (let i = 0; i < 100 && !existsSync(join(work, 'pasted')); i++) await sleep(50)
    assert.deepEqual(readFileSync(join(work, 'pasted'), 'utf8').trim().split('\n').map(l => JSON.parse(l)), [['paper:0.1', 'first, typed']])
    await sleep(600)
    assert.ok(!existsSync(join(work, 'resumed')), 'the next prompt waits for the turn to end')
    assert.deepEqual([queue.current?.id, queue.pending.length, JSON.parse(readFileSync(queueFile, 'utf8')).prompts.length], [1, 1, 1])
    appendFileSync(liveLog, JSON.stringify({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }) + '\n')
    for (let i = 0; i < 100 && !existsSync(join(work, 'resumed')); i++) await sleep(50)
    for (let i = 0; i < 40 && queue.current; i++) await sleep(50)
    assert.equal(readFileSync(join(work, 'resumed-prompt'), 'utf8'), 'second, resumed')
    const [where, ...args] = readFileSync(join(work, 'resumed'), 'utf8').trim().split(' ')
    assert.equal(where, realpathSync(folder))
    assert.deepEqual(args.slice(-2), ['--resume', headless])
    assert.ok(!args.includes('--no-session-persistence'))
    assert.deepEqual(posts, [['session-prompt', { id: 1, lease: 'l1', ok: true, started: true }], ['session-prompt', { id: 2, lease: 'l2', ok: true, started: true }]])
    // a session that is gone fails its prompt, said once
    queue.add({ id: 3, lease: 'l3', text: 'lost', local_session: 'ffff6666-0000-4000-8000-000000000006', session_id: 9 })
    for (let i = 0; i < 40 && posts.length < 3; i++) await sleep(50)
    assert.deepEqual(posts[2], ['session-prompt', { id: 3, lease: 'l3', ok: false, error: 'The local session working directory was not found.' }])
    on = false
    await done
  } finally { pane.kill() }
})

test('what is typed into a terminal keeps its words and line breaks, never a key; keys and logins stay out of a private tree', async () => {
  const ss = await import('../src/sessions.js')
  assert.equal(ss.typeable('one\r\ntwo\tthree\x1b[201~\x1b[Zfour\x07'), 'one\ntwo\tthree[201~[Zfour')
  for (const path of ['.ssh/id_ed25519', 'home/.aws/credentials', '.config/gh/hosts.yml', '.claude/.credentials.json', 'id_ecdsa', '.git-credentials'])
    assert.equal(ss.privatePath(path), true, path)
  for (const path of ['src/main.js', 'docs/config.md', 'claude.md']) assert.equal(ss.privatePath(path), false, path)
  assert.equal(ss.safeWorkspace(homedir()), false)
})

test('a session in the desktop app\'s terminal is handed to the app, which types it and answers; a stale or closed app is passed over', async () => {
  const s = await import('../src/sessions.js')
  const dir = s.APP_DIR(), terminals = join(dir, 'terminals.json')
  mkdirSync(join(dir, 'prompts'), { recursive: true })
  writeFileSync(terminals, JSON.stringify({ pid: process.pid, updated_at: Date.now(), sessions: [{ session: 'sess-1', terminal: 't1', app: 'claude' }] }))
  assert.deepEqual(s.appTerminal('sess-1'), { session: 'sess-1', terminal: 't1', app: 'claude' })
  assert.equal(s.appTerminal('sess-2'), null)
  // the app takes what is handed to it and says it typed it
  const typed = []
  const app = setInterval(() => {
    for (const f of listDir(join(dir, 'prompts'))) {
      if (f.endsWith('.ack.json')) continue
      const p = JSON.parse(readFileSync(join(dir, 'prompts', f), 'utf8'))
      if (typed.some(x => x.id === p.id)) continue
      typed.push(p)
      writeFileSync(join(dir, 'prompts', p.id + '.ack.json'), JSON.stringify({ state: p.text === 'fail' ? 'error' : 'typed' }))
    }
  }, 20)
  try {
    assert.equal(await s.appSend('sess-1', 'Look at\x1b[201~ room 7\x9b', { pollMs: 10 }), true)
    assert.equal(typed[0].session, 'sess-1')
    assert.equal(typed[0].text, 'Look at room 7')
    assert.equal(await s.appSend('sess-1', 'fail', { pollMs: 10 }), false)
  } finally { clearInterval(app) }
  // nothing is left behind, and an app that stopped answering is waited for no longer than asked
  assert.deepEqual(listDir(join(dir, 'prompts')), [])
  assert.equal(await s.appSend('sess-1', 'nobody', { timeout: 60, pollMs: 10 }), false)
  assert.deepEqual(listDir(join(dir, 'prompts')), [])
  // a reading older than fifteen seconds, or from a process that ended, says nothing
  writeFileSync(terminals, JSON.stringify({ pid: process.pid, updated_at: Date.now() - 60_000, sessions: [{ session: 'sess-1' }] }))
  assert.equal(s.appTerminal('sess-1'), null)
  writeFileSync(terminals, JSON.stringify({ pid: 2 ** 22 + 17, updated_at: Date.now(), sessions: [{ session: 'sess-1' }] }))
  assert.equal(s.appTerminal('sess-1'), null)
})

function listDir(dir) {
  return existsSync(dir) ? execFileSync('ls', [dir], { encoding: 'utf8' }).split('\n').filter(Boolean) : []
}

test('Codex starts only for the chosen team or a sole membership, on a new Mac approval', async () => {
  const { standbyPlan } = await import('../src/login.js')
  const choose = (teams, options = {}, platform = 'darwin') => standbyPlan(teams, { added: true, ...options }, platform)
  assert.deepEqual(choose(['lab', 'studio'], { target: 'studio' }), { team: 'studio', start: true })
  assert.deepEqual(choose(['lab']), { team: 'lab', start: true })
  assert.equal(choose(['lab', 'studio']).team, undefined)
  assert.equal(choose([]).team, undefined)
  assert.equal(choose(['lab'], { target: 'elsewhere' }).team, undefined)
  assert.equal(choose(['lab'], { skipStandby: true }).start, false)
  assert.equal(choose(['lab'], { added: false }).start, false)
  for (const os of ['linux', 'win32']) assert.equal(choose(['lab'], {}, os).start, false)
})
