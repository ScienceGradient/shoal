// The interactive `shoal`: what it decides (term.js, shell.js's plain functions), and the whole of it run against a real
// local Shoal site with a terminal that is two streams here: keys go in, the screen comes out. The person signs in the
// way the desktop app does and talks as themselves. Skipped without a site with team spaces and a test database.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { skip, teamSite } from './team-site.js'
import { between, edit, field, fit, keyReader, plain, rowBy, rowsOf, strip, view, width } from '../src/term.js'

// This file loads the CLI's own modules into this process, and home.js fixes where it keeps things (~/.shoal) the
// moment it is loaded: so the folder is named here, before anything loads it. Without this the tests below wrote the
// site of the test into the real ~/.shoal/config.json of whoever ran them.
process.env.SHOAL_HOME = join(mkdtempSync(join(tmpdir(), 'shoal-shell-')), '.shoal')

/** A folder with sessions of both clients in it, as their own logs keep them, and others that are not this folder's. */
function projectFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-project-'))), dir = join(root, 'tide'), other = join(root, 'elsewhere')
  const claude = join(root, 'claude'), codex = join(root, 'codex')
  for (const d of [dir, join(dir, 'api'), other, join(claude, 'projects', 'tide'), join(claude, 'projects', 'elsewhere'), join(codex, 'sessions', '2026', '12', '21')]) mkdirSync(d, { recursive: true })
  const log = (path, rows) => writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  const A = '11111111-1111-4111-8111-111111111111', B = '22222222-2222-4222-8222-222222222222', C = '33333333-3333-4333-8333-333333333333'
  log(join(claude, 'projects', 'tide', A + '.jsonl'), [
    { type: 'user', isMeta: true, cwd: dir, gitBranch: 'login', message: { content: '<local-command-caveat>not typed</local-command-caveat>' } },
    { type: 'user', cwd: dir, gitBranch: 'login', message: { content: [{ type: 'text', text: '把登录页的空状态\x1b[2J加上' }] } },
    { type: 'assistant', cwd: dir, message: { content: [{ type: 'text', text: 'done' }] } },
    { type: 'user', cwd: dir, message: { content: [{ type: 'tool_result', content: 'not typed either' }] } },
    { type: 'user', cwd: dir, message: { content: '<system-reminder>nor this</system-reminder>' } },
    { type: 'user', cwd: dir, message: { content: '错误提示挪到输入框下面，\n不要弹窗' } },
    { type: 'assistant', cwd: dir, message: { content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: '先看一下 login.tsx' }, { type: 'tool_use', name: 'Read', input: { file_path: 'login.tsx' } }] } },
    { type: 'assistant', cwd: dir, message: { content: [{ type: 'text', text: '已改 login.tsx：错误提示在输入框下面\x1b[2J。\nnpm test login 通过 14 个。' }] } }])
  log(join(claude, 'projects', 'tide', 'agent-abc.jsonl'), [{ type: 'user', cwd: dir, message: { content: 'a subagent' } }])
  log(join(claude, 'projects', 'tide', B + '.jsonl'), [{ type: 'user', cwd: dir, isSidechain: true, message: { content: 'a sidechain' } }])
  log(join(claude, 'projects', 'elsewhere', C + '.jsonl'), [{ type: 'user', cwd: other, message: { content: 'another folder' } }])
  log(join(codex, 'sessions', '2026', '12', '21', `rollout-2026-12-21T10-00-00-${C}.jsonl`), [
    { type: 'session_meta', payload: { id: C, cwd: join(dir, 'api'), git: { branch: 'main' } } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /Users/example/private\n<INSTRUCTIONS>private</INSTRUCTIONS>' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
    { type: 'event_msg', payload: { type: 'user_message', message: '跑一下 api 的测试' } }])
  log(join(codex, 'sessions', '2026', '12', '21', `rollout-2026-12-21T11-00-00-${B}.jsonl`), [{ type: 'session_meta', payload: { id: B, cwd: other } }, { type: 'event_msg', payload: { type: 'user_message', message: 'elsewhere' } }])
  return { dir, claude, codex, A, C }
}

test('↑ and ↓ walk the lines sent before: newest first, the line being written kept, and kept between runs', async () => {
  const sh = await import('../src/shell.js')
  const h = sh.newHistory(['one', 'two', '', 7])
  assert.deepEqual(h.list, ['one', 'two'], 'only lines')
  assert.equal(sh.recall(h, 'half a li', false), null, '↓ with nothing walked: nothing')
  assert.equal(sh.recall(h, 'half a li', true), 'two')
  assert.equal(sh.recall(h, 'two', true), 'one')
  assert.equal(sh.recall(h, 'one', true), null, 'the oldest: no further')
  assert.equal(sh.recall(h, 'one', false), 'two')
  assert.equal(sh.recall(h, 'two', false), 'half a li', '↓ past the newest: what was being written')
  assert.equal(sh.recall(h, 'half a li', false), null)
  assert.equal(sh.remember(h, 'two'), false, 'the same line again is not a second one')
  assert.equal(sh.remember(h, '   '), false)
  assert.equal(sh.remember(h, '/who'), true)
  assert.deepEqual(h.list, ['one', 'two', '/who'])
  assert.equal(sh.recall(sh.newHistory(), 'x', true), null, 'nothing sent yet')
  for (let i = 0; i < 250; i++) sh.remember(h, 'line ' + i)
  assert.equal(h.list.length, 200)
  const file = sh.historyFile(join(mkdtempSync(join(tmpdir(), 'shoal-history-')), 'history.json'))
  assert.deepEqual(file.load(), [], 'no file yet')
  file.save(h.list)
  assert.deepEqual(file.load().slice(-2), ['line 248', 'line 249'])
})

test('the folder shoal starts in is a project: the sessions of Claude Code and Codex that work in it, from their own logs', async () => {
  const f = projectFixture(), was = [process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]
  process.env.CLAUDE_CONFIG_DIR = f.claude; process.env.CODEX_HOME = f.codex
  try {
    const { projectOf, projectSessions, resumeCommand, startCommand } = await import('../src/project.js')
    const sh = await import('../src/shell.js')
    const project = projectOf(f.dir)
    assert.deepEqual([project.dir, project.name], [f.dir, 'tide'])
    // nothing says which of them run (no `claude` to ask): a log written in the last two minutes is taken to be at work
    const rows = projectSessions(project, Date.now(), null).sort((a, b) => a.kind.localeCompare(b.kind))
    // hers alone: not the subagent's log, the sidechain, or what works in another folder; what a client put around her
    // words is not a title, and nothing of a log can move the cursor
    assert.deepEqual(rows.map(r => [r.kind, r.key, r.cwd, r.title, r.branch, r.where, r.state]), [
      ['claude-code', f.A, f.dir, '把登录页的空状态[2J加上', 'login', '', 'working'],
      ['codex', f.C, join(f.dir, 'api'), '跑一下 api 的测试', 'main', 'api', 'working']])
    assert.deepEqual(resumeCommand(rows[0]).slice(1), ['--resume', f.A])
    assert.deepEqual(resumeCommand(rows[1]).slice(1), ['resume', f.C])
    // a Codex conversation another program holds the lock of takes nothing from here: told by who has the lock open
    const { forkCommand, heldElsewhere } = await import('../src/project.js')
    assert.deepEqual(forkCommand(rows[1]).slice(1), ['fork', f.C])
    assert.deepEqual(forkCommand(rows[0]).slice(1), ['--resume', f.A, '--fork-session'])
    assert.equal(heldElsewhere(rows[1]), false, 'no lock, nobody holds it')
    mkdirSync(join(f.codex, 'thread-writer-locks'))
    writeFileSync(join(f.codex, 'thread-writer-locks', f.C + '.lock'), '')
    assert.equal(heldElsewhere(rows[1]), false, 'a lock nobody has open is one left behind')
    assert.equal(heldElsewhere(rows[0]), false, 'Claude Code keeps no such lock')
    if (!spawnSync('lsof', ['-v']).error) {
      const fd = openSync(join(f.codex, 'thread-writer-locks', f.C + '.lock'), 'r')
      try { assert.equal(heldElsewhere(rows[1]), true, 'held by a program that has it open') } finally { closeSync(fd) }
    }
    assert.deepEqual(startCommand('codex', '修一下').slice(1), ['修一下'])
    assert.deepEqual(startCommand('claude').slice(1), [])
    const st = { ...sh.newState('ada'), spaces: [], cols: 80, project: { ...project, sessions: rows } }, now = Date.now()
    const lines = sh.projectLines(st, now).map(strip)
    assert.equal(lines[0], 'tide  2 sessions of Claude Code and Codex in this project, on this computer')
    assert.match(lines[1], /^ {3}1 ◆ Claude Code working {2}把登录页的空状态\[2J加上 {2}login · just now$/)
    assert.match(lines[2], /^ {3}2 ◆ Codex {7}working {2}跑一下 api 的测试 {2}main · api · just now$/)
    assert.ok(sh.projectLines({ ...st, cols: 50 }, now).every(l => width(l) <= 50 || /\/sessions/.test(l)), 'a row is one line, whatever the window')
    assert.deepEqual(sh.projectLines({ ...st, project: { ...project, sessions: [] } }), [], 'no part of the screen for a folder nothing worked in')
  } finally {
    for (const [k, v] of [['CLAUDE_CONFIG_DIR', was[0]], ['CODEX_HOME', was[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})
test('which Claude Code sessions run, and how they stand, is what `claude agents --json` says; without an answer the logs are gone by', async () => {
  const f = projectFixture(), was = [process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]
  process.env.CLAUDE_CONFIG_DIR = f.claude; process.env.CODEX_HOME = f.codex
  try {
    const { claudeAgents, projectOf, projectSessions, resumeCommand, sessionTurns } = await import('../src/project.js')
    const sh = await import('../src/shell.js')
    // asked as its own help says a script may: `claude agents --json`, three seconds at most, nothing of it on the screen
    const asked = [], D = '44444444-4444-4444-8444-444444444444', E = '55555555-5555-4555-8555-555555555555'
    const list = [{ pid: 1, cwd: f.dir, kind: 'interactive', startedAt: Date.now() - 3600_000, sessionId: f.A, name: '登录页\x1b[2J 改版', status: 'busy' },
      { pid: 2, cwd: join(f.dir, 'api'), kind: 'interactive', startedAt: Date.now() - 600_000, sessionId: D, name: '', status: 'idle' },
      { pid: 3, cwd: join(f.dir, '..', 'elsewhere'), kind: 'interactive', startedAt: Date.now(), sessionId: E, name: 'another folder', status: 'busy' }, { pid: 4 }, null]
    assert.deepEqual(claudeAgents((bin, args, o) => { asked.push([bin, args, o.timeout, o.stdio]); return { status: 0, stdout: JSON.stringify(list) } }, 'claude').map(a => a.sessionId), [f.A, D, E])
    assert.deepEqual(asked, [['claude', ['agents', '--json'], 3000, ['ignore', 'pipe', 'ignore']]])
    // no `claude`, one that fails, one that does not answer in time, an answer that is no list: nothing is known
    assert.equal(claudeAgents(() => assert.fail('nothing to ask'), null), null)
    for (const r of [{ status: 1, stdout: '[]' }, { status: null, error: Object.assign(new Error('spawnSync claude ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: '' },
      { status: 0, stdout: 'Usage: claude agents' }, { status: 0, stdout: '{"sessions":[]}' }, { status: 0, stdout: '' }]) assert.equal(claudeAgents(() => r, 'claude'), null)
    assert.equal(claudeAgents(() => { throw new Error('EACCES') }, 'claude'), null)

    const project = projectOf(f.dir), now = Date.now(), running = claudeAgents(() => ({ status: 0, stdout: JSON.stringify(list) }), 'claude')
    const rows = projectSessions(project, now, running)
    // the one in the logs carries the state and the name Claude Code gives it; the one that runs here and has written
    // nothing yet is listed too; the one that runs in another folder is not; Codex has no such answer, and stays a guess
    assert.deepEqual(rows.map(r => [r.kind, r.key, r.state, !!r.live, r.title, r.where]).sort((a, b) => a[1].localeCompare(b[1])), [
      ['claude-code', f.A, 'working', true, '登录页[2J 改版', ''], ['codex', f.C, 'working', false, '跑一下 api 的测试', 'api'], ['claude-code', D, 'idle', true, '', 'api']])
    assert.deepEqual(resumeCommand(rows.find(r => r.key === D)).slice(1), ['--resume', D])
    // idle, waiting for its person, and not running at all
    const stands = status => projectSessions(project, now, [{ ...list[0], status }]).find(r => r.key === f.A)
    assert.deepEqual([stands('idle'), stands('waiting_for_input'), stands('something new')].map(r => [r.state, r.live]), [['idle', true], ['waiting', true], ['idle', true]])
    const none = projectSessions(project, now, [])
    assert.deepEqual(none.map(r => [r.kind, r.state, !!r.live]).sort(), [['claude-code', 'off', false], ['codex', 'working', false]], 'Claude Code answered, and it is not among them')
    assert.deepEqual(projectSessions(project, now, null).map(r => [r.kind, r.state, !!r.live]).sort(), [['claude-code', 'working', false], ['codex', 'working', false]], 'no answer: as before')
    // on the first screen: green where it runs and is idle, sand at work, dim where it does not run
    const first = sessions => sh.projectLines({ ...sh.newState('ada'), cols: 100, project: { ...project, sessions } }, now)
    assert.match(first([stands('idle')])[1], /\x1b\[32m◆\x1b\[0m Claude Code \x1b\[32midle\x1b\[0m/)
    assert.match(first([stands('busy')])[1], /\x1b\[38;2;217;178;106m◆\x1b\[0m Claude Code \x1b\[38;2;217;178;106mworking\x1b\[0m/)
    assert.match(first(none.filter(r => r.kind !== 'codex'))[1], /\x1b\[2m◆\x1b\[0m Claude Code \x1b\[2midle\x1b\[0m/)
    assert.match(strip(first(rows.filter(r => r.key === D))[1]), /^ {3}1 ◆ Claude Code idle {2}… {2}api · 10m ago$/, 'no title yet')

    // the last turns of one, from the end of its log: what she wrote and the last thing it answered, one plain line each
    assert.deepEqual(sessionTurns(rows.find(r => r.key === f.A)), [{ user: '把登录页的空状态[2J加上', said: 'done' }, { user: '错误提示挪到输入框下面， 不要弹窗', said: '已改 login.tsx：错误提示在输入框下面[2J。 npm test login 通过 14 个。' }])
    assert.deepEqual(sessionTurns(rows.find(r => r.key === f.A), 1).map(x => x.user), ['错误提示挪到输入框下面， 不要弹窗'])
    assert.deepEqual(sessionTurns(rows.find(r => r.key === D)), [], 'no log yet')
  } finally {
    for (const [k, v] of [['CLAUDE_CONFIG_DIR', was[0]], ['CODEX_HOME', was[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
})

test('the list /sessions opens: this computer’s and the team’s under their names, one row each by columns, as many as the window holds, and what Space shows under them', async () => {
  const sh = await import('../src/shell.js')
  const { useLang } = await import('../src/lang.js')
  const now = Date.now(), local = (n, o = {}) => ({ kind: 'claude-code', key: 'k' + n, hash: 'h' + n, cwd: '/tide', at: now - n * 60_000, state: 'off', title: '会话 ' + n, branch: 'b' + n, where: '', log: null, ...o })
  const team = [{ id: 7, agent: 'bob-bot', owner: 'bob', client: 'codex', label: '生产发布：蓝绿切换', branch: 'release/1221', state: 'working', online: true, last_active_at: now, space: 'ink-lab', group: 'General', groupId: 1 },
    { id: 8, agent: 'ada-claude', owner: 'ada', client: 'claude-code', label: 'Login', branch: '', state: 'idle', online: false, last_active_at: now - 7200_000, space: 'ink-lab', group: 'design', groupId: 2 },
    { id: 9, agent: 'juno-claude', owner: 'juno', client: 'claude-code', label: 'told once', state: 'idle', online: true, last_active_at: now, space: 'ink-lab', group: 'General', groupId: 1, hash: 'h1' }]
  const st = { ...sh.newState('juno'), spaces: [{ login: 'ink-lab', people: [{ login: 'bob', name: '周远' }], agents: [], groups: [] }], rows: 24,
    project: { name: 'tide', dir: '/tide', sessions: [local(1, { state: 'working', live: true, title: '登录页空状态和错误提示', branch: 'login-redesign', shared: 'General' }), local(2, { state: 'idle', live: true, where: 'api' }), local(3, { kind: 'codex', state: 'idle' })] } }
  st.picker = sh.sessionsPicker(st, team)
  assert.deepEqual(st.picker.items.map(i => (i.local ? i.n : i.team.agent)), [1, 2, 3, 'bob-bot', 'ada-claude'], 'one of this computer that a group shows is told once, here')
  let f = sh.footer(st, 120, now)
  assert.deepEqual(f.lines.slice(0, -3).filter(Boolean).map(strip), [
    'On this computer  tide',
    '›  1 ◆ working  登录页空状态和错误提示  Claude Code · login-redesign · just now · seen in #General',
    '   2 ◆ idle     会话 2                  Claude Code · b2 · api · 2m ago',
    '   3 ◆ idle     会话 3                  Codex · b3 · 3m ago',
    'In the team',
    '     ◆ working  生产发布：蓝绿切换      bob-bot 周远 · Codex · release/1221 · #General · just now',
    '     ◆ offline  Login                   ada-claude ada · Claude Code · #design · 2h ago'])
  // one's own on one's other computers, between the two: called by its computer; one a group shows is told there once
  const mine = [{ id: 20, hash: 'x20', agent: 'juno-claude', owner: 'juno', client: 'claude-code', label: '登录页空状态', branch: 'login-redesign', state: 'working', online: true, device: 'macbook-air', last_active_at: now, space: 'ink-lab', group: '', groupId: null },
    { id: 8, hash: 'x8', agent: 'juno-codex', owner: 'juno', client: 'codex', label: 'dev', branch: '', state: 'idle', online: true, device: '', last_active_at: now - 3600_000, space: 'ink-lab', group: 'design', groupId: 2 },
    { id: 21, hash: 'h2', agent: 'juno-claude', owner: 'juno', client: 'claude-code', label: 'here already', branch: '', state: 'idle', online: true, device: 'macbook-air', last_active_at: now, space: 'ink-lab', group: '', groupId: null }]
  st.picker = sh.sessionsPicker(st, team, mine)
  assert.deepEqual(st.picker.items.map(i => (i.local ? i.n : i.mine ? 'mine:' + i.team.id : i.team.id)), [1, 2, 3, 'mine:20', 'mine:8', 7])
  assert.deepEqual(sh.footer(st, 120, now).lines.slice(4, 8).map(strip), [
    'On your other computers',
    '     ◆ working  登录页空状态            macbook-air · Claude Code · login-redesign · just now',
    '     ◆ idle     dev                     another computer · Codex · #design · 1h ago',
    'In the team'])
  // Tab goes group by group, and round
  assert.deepEqual([0, 3, 5].map(index => sh.nextGroup({ ...st.picker, index })), [3, 5, 0])
  st.picker.index = 3
  assert.match(strip(sh.footer(st, 120, now).lines.at(-2)), /^it runs on macbook-air: a line reaches it from here once a group shows it · s shows it in a group/)
  st.picker.index = 4
  assert.match(strip(sh.footer(st, 120, now).lines.at(-2)), /^Enter goes to #design, with @juno-codex begun on the line/)
  st.picker = sh.sessionsPicker(st, team)
  // colour says how each stands: sand at work, green running and idle, dim where nothing says it runs, or it is away
  assert.deepEqual(f.lines.slice(0, 7).map(l => /\x1b\[([0-9;]+)m◆/.exec(l)?.[1]), [undefined, '38;2;217;178;106', '32', '2', undefined, '38;2;217;178;106', '2'])
  assert.match(strip(f.lines[f.row]), /^Enter goes on in it, in Claude Code · f from a copy of it · s stops showing it in #General$/)
  assert.match(strip(f.lines.at(-1)), /↑↓ choose .*Tab next group .*Space preview .*Esc close/)
  assert.match(strip(f.lines.at(-1)), /Esc close.*1 \/ 5/)
  st.picker.index = 3
  assert.match(strip(sh.footer(st, 120, now).lines.at(-2)), /^Enter goes to #General, with @bob-bot begun on the line$/)
  // a Codex one that another program holds: the row says so, and the line says the way on
  st.project.sessions[2].held = true
  st.picker.index = 2
  f = sh.footer(st, 120, now)
  assert.match(strip(f.lines[3]), /^› {2}3 ◆ idle {5}会话 3 +Codex · open elsewhere · b3 · 3m ago$/)
  assert.match(strip(f.lines[f.row]), /^Enter follows the original session read-only$/)
  st.project.sessions[2].held = false
  st.picker.index = 3
  // a narrow window: one row each, none wider than it, the title giving way by columns
  for (const cols of [40, 60, 80]) for (const l of sh.footer(st, cols, now).lines) assert.ok(width(l) <= cols - 1, `${cols}: ${strip(l)}`)
  assert.match(strip(sh.footer(st, 60, now).lines[1]), /^ {3}1 ◆ working {2}登录页空状态和… {2}Claude Code · login-redes…$/, 'the title gives way, then where it is')

  // what Space shows of the one chosen: its title, then its last turns, two rows a line at most, cut by columns
  st.picker.index = 0
  st.picker.peek = { title: '登录页空状态和错误提示', person: 'you', agent: 'Claude Code', notes: [], turns: [{ user: '把登录页的空状态加上', said: 'done' }, { user: '错误提示挪到输入框下面，不要弹窗', said: '已改 login.tsx 和 login.css：' + '错误提示在输入框下面。'.repeat(12) }] }
  f = sh.footer(st, 80, now)
  const under = f.lines.slice(7, -3).filter(Boolean).map(strip)
  assert.deepEqual(under.slice(0, 4), ['── 登录页空状态和错误提示 ────────', '  ● you  把登录页的空状态加上', '  ◆ Claude Code  done', '  ● you  错误提示挪到输入框下面，不要弹窗'])
  assert.equal(under.length, 6)
  assert.match(under[4], /^ {2}◆ Claude Code {2}已改 login\.tsx 和 login\.css：错误提示/)
  assert.match(under[5], /^ {16}\S+…$/)
  for (const l of f.lines) assert.ok(width(l) <= 79, strip(l))
  // a session of someone else's: what its group shows of it, and that this is all
  st.picker.peek = { title: '生产发布：蓝绿切换', person: '周远', agent: 'bob-bot', turns: [], notes: ['bob-bot · Codex · release/1221 · working · #General', 'only the part of it shown in the group can be seen from here'] }
  assert.deepEqual(sh.footer(st, 80, now).lines.slice(7, 10).map(strip), ['── 生产发布：蓝绿切换 ────────', '  bob-bot · Codex · release/1221 · working · #General', '  only the part of it shown in the group can be seen from here'])
  st.picker.peek = { title: 'x', person: 'you', agent: 'Codex', turns: [], notes: [] }
  assert.equal(strip(sh.footer(st, 80, now).lines[8]), '  nothing was said in it yet')

  // more than the window holds: the rows follow the one chosen, and the foot stays inside the window with Space open
  st.project.sessions = Array.from({ length: 30 }, (_, i) => local(i + 1))
  st.picker = sh.sessionsPicker(st, team)
  f = sh.footer(st, 100, now)
  assert.deepEqual([f.lines.length, strip(f.lines[1]).slice(0, 6), strip(f.lines[19]).slice(0, 6)], [24, '›  1 ◆', '  19 ◆'])
  st.picker.index = 31
  f = sh.footer(st, 100, now)
  assert.deepEqual(f.lines.slice(-13, -3).map(l => strip(l).slice(0, 6)), ['  24 ◆', '  25 ◆', '  26 ◆', '  27 ◆', '  28 ◆', '  29 ◆', '  30 ◆', 'In the', '     ◆', '›    ◆'])
  for (const rows of [14, 24, 50]) for (const index of [0, 15, 31]) {
    st.rows = rows; st.picker.index = index
    st.picker.peek = { title: 't', person: 'you', agent: 'Codex', notes: [], turns: [1, 2, 3].map(n => ({ user: '问'.repeat(200), said: '答'.repeat(200) })) }
    f = sh.footer(st, 100, now)
    assert.ok(f.lines.length === rows, `${f.lines.length} rows in a window of ${rows}`)
    assert.ok(f.lines.some(l => strip(l).startsWith('›')), 'the one chosen is among them')
    assert.match(strip(f.lines.slice(0, -3).filter(Boolean).at(-1)), /^ {11}答+…$/, 'the newest turn stays')
  }
  st.rows = 24

  // /sessions with words: every word is in what the row says of it (its computer, its client, @agent, #group, its title)
  const found = q => sh.sessionsPicker(st, team, mine, q).items.map(i => (i.local ? i.n : i.team.id))
  st.project.sessions = [local(1, { title: '登录页' }), local(2, { kind: 'codex' })]
  assert.deepEqual([found('macbook claude'), found('@bob-bot'), found('CODEX #design'), found('登录页'), found('no such')], [[20], [7], [8], [1, 20], []])
  st.picker = sh.sessionsPicker(st, team, mine, 'no such')
  assert.equal(strip(sh.footer(st, 100, now).lines[0]), 'No matching sessions.')
  // where Enter and d lead from one's own: only where the site says a line there reaches this very session
  const own = { id: 30, agent: 'juno-codex', owner: 'juno', client: 'codex', hash: 'x30', online: true, space: 'ink-lab', group: 'design', groupId: 2 }
  const at = { ...st, spaces: [{ login: 'ink-lab', people: [], agents: [{ name: 'juno-codex', owner: 'juno' }], groups: [{ id: 2, name: 'design' }] }] }
  const goes = async (answer, dm = false, x = own) => { let asked; const to = await sh.sessionDestination(at, x, dm, async p => { asked = p; return answer }); return [asked, to?.kind, to?.login ?? to?.id] }
  const one = [{ id: 30, agent: 'juno-codex', owner: 'juno', hash: 'x30', online: true }], two = [...one, { ...one[0], id: 31, hash: 'x31' }]
  assert.deepEqual(await goes({ sessions: two, targetMatches: true }), ['/api/spaces/ink-lab/groups/2/sessions?target=30&via=group', 'group', 2])
  assert.deepEqual(await goes({ sessions: two, targetMatches: true }, true), ['/api/spaces/ink-lab/groups/2/sessions?target=30&via=dm', 'dm', 'juno-codex'])
  assert.equal((await goes({ sessions: two, targetMatches: false }))[1], 'another')
  assert.equal((await goes({ sessions: two }))[1], 'another', 'a site that does not say which, and there are two')
  assert.equal((await goes({ sessions: one }))[1], 'group', 'a site that does not say which, and there is one')
  assert.equal((await goes({ sessions: [{ ...one[0], online: false }] }))[1], undefined, 'gone away meanwhile')

  // nothing here, and nothing in the team: said, and Enter and Space have nothing to take
  st.project.sessions = []
  st.picker = sh.sessionsPicker(st, [])
  assert.deepEqual(sh.footer(st, 100, now).lines.slice(0, 2).map(strip), ['On this computer  tide', '  No session of Claude Code or Codex has worked in this folder in the last two weeks.'])
  assert.match(strip(sh.footer(st, 100, now).lines.at(-2)), /^Esc closes the list$/)
  st.picker = sh.sessionsPicker(st, team)
  assert.deepEqual(sh.footer(st, 100, now).lines.slice(0, 4).map(l => strip(l).slice(0, 12)), ['On this comp', '  No session', 'In the team', '›    ◆ worki'])
  try {
    useLang('zh')
    st.project.sessions = [local(1, { state: 'working', live: true }), local(2, { state: 'waiting', live: true }), local(3)]
    st.picker = sh.sessionsPicker(st, team)
    const zh = sh.footer(st, 100, now).lines.map(strip)
    assert.deepEqual(zh.slice(0, 7), ['这台电脑上  tide', '›  1 ◆ 在跑  会话 1              Claude Code · b1 · 刚刚', '   2 ◆ 等你  会话 2              Claude Code · b2 · 2 分钟前',
      '   3 ◆ 空闲  会话 3              Claude Code · b3 · 3 分钟前', '团队里', '     ◆ 在跑  生产发布：蓝绿切换  bob-bot 周远 · Codex · release/1221 · #General · 刚刚', '     ◆ 离线  Login               ada-claude ada · Claude Code · #design · 2 小时前'])
    assert.match(zh.at(-2), /^回车进 Claude Code 接着干 · f 从副本接着干 · s 公开到群$/)
    assert.match(zh.at(-1), /↑↓ 选择 .*Tab 下一组 .*空格预览 .*Esc 关闭/)
    assert.match(zh.at(-1), /Esc 关闭.*1 \/ 5/)
  } finally { useLang('en') }
})

const { DIR } = await import('../src/home.js')
assert.equal(DIR, process.env.SHOAL_HOME)

test('a terminal’s columns: CJK takes two, an escape code none; a line is cut to the window with its colour closed', () => {
  assert.equal(width('周四 14点 ok'), 12)
  assert.equal(width('\x1b[32m● ada\x1b[0m'), 5)
  assert.equal(fit('\x1b[32m接口文档我放团队文件了\x1b[0m', 9), '\x1b[32m接口文档…\x1b[0m')
  assert.equal(fit('short', 9), 'short')
  assert.equal(between('left', 'right', 12), 'left   right')
  assert.equal(between('a long left side', 'right', 12), 'a long left…')
  assert.deepEqual(view('abcdefghij', 10, 5), { shown: 'ghij', column: 4 })
  assert.deepEqual(view('你好世界', 6, 80), { shown: '你好世界', column: 8 })
})

test('what someone else wrote is made plain before it reaches the terminal: no escape code, no control character, no bidi override', () => {
  assert.equal(plain('ok\x1b[2J\x1b]0;title\x07 \rspoofed\x9b31m\u202e'), 'ok[2J]0;title \nspoofed31m'.replace('\n', ' '))
  assert.equal(plain('one\r\ntwo\tthree\x00', true), 'one\ntwo three')
  assert.equal(plain(null), '')
})

test('wheel and paging keys move the session list without typing mouse coordinates or closing the screen', () => {
  const read = keyReader()
  assert.deepEqual(read('\x1b[<64;3;9M\x1b[<65;100;22M\x1b[5~\x1b[6~').map(k => k.name), ['wheelUp', 'wheelDown', 'pageUp', 'pageDown'])
  assert.deepEqual(read('\x1b[<0;2;4M\x1b[<0;2;4m'), [{ name: 'click', column: 2, row: 4 }])
  assert.deepEqual(read('\x1b[Ma42\x1b[M 42\x1b[M#42'), [{ name: 'wheelDown' }])
  assert.deepEqual(read('\x1b[<65;12;').concat(read('6M')), [{ name: 'wheelDown' }])
})

test('keys: arrows, control keys and Esc are named; what is pasted is one text once it has all come, and its line breaks never send', () => {
  const read = keyReader()
  assert.deepEqual(read('@ca\t\x1b[A\x1b').concat(read('\r')).map(k => k.name + (k.text ? ':' + k.text : '')), ['text:@ca', 'tab', 'up', 'escape', 'enter'])
  assert.deepEqual(read('\x0b\x03\x04\x7f\x1b[3~\x1b[Z').map(k => k.name), ['jump', 'interrupt', 'eof', 'backspace', 'delete', 'back'])
  assert.deepEqual(read('a\x1b[200~line one\nline'), [{ name: 'text', text: 'a' }])
  assert.deepEqual(read(' two\r\x1b[201~!\r'), [{ name: 'text', text: 'line one\nline two', pasted: true }, { name: 'text', text: '!' }, { name: 'enter' }])
  let line = { text: '', at: 0 }
  for (const k of read('你好😀x\x7f\x7f\x1b[D\x1b[Da')) line = edit(line, k)
  assert.deepEqual(line, { text: 'a你好', at: 1 })
  assert.deepEqual(edit({ text: 'tell the group', at: 14 }, { name: 'word' }), { text: 'tell the ', at: 9 })
  // a line break in what is written: Ctrl+J, Option+Enter, Shift+Enter where the terminal tells it apart; Enter alone sends
  assert.deepEqual(read('a\nb\x1b\rc\x1b[13;2ud\x1b[27;2;13~\r').map(k => k.text || k.name), ['a', 'newline', 'b', 'newline', 'c', 'newline', 'd', 'newline', 'enter'])
  line = { text: '', at: 0 }
  for (const k of read('第一行\nab\nthird')) line = edit(line, k)
  assert.equal(line.text, '第一行\nab\nthird')
  assert.deepEqual(field(line.text, line.at, 40), { rows: ['第一行', 'ab', 'third'], row: 2, column: 5 })
  assert.deepEqual(field(line.text, line.at, 40, 2), { rows: ['ab', 'third'], row: 1, column: 5 }, 'the rows around the cursor, where they are many')
  // up and down keep the column, by columns; home, end and Ctrl+U are the row's; null past the first and the last row
  const two = rowBy(line, true), one = rowBy({ ...two, at: two.at - 0 }, true)
  assert.deepEqual([two.at, one.at, rowBy(one, true), rowBy(line, false), rowBy(one, false).at], [6, 1, null, null, 6])
  assert.deepEqual([edit(two, { name: 'home' }).at, edit(line, { name: 'home' }).at, edit(one, { name: 'end' }).at], [4, 7, 3])
  assert.deepEqual(edit(line, { name: 'kill' }), { text: '第一行\nab\n', at: 7 })
})

const person = (login, o = {}) => ({ login, online: false, via: null, client: null, seen_at: null, personal_agent: false, you: false, ...o })
async function sample() {
  const sh = await import('../src/shell.js')
  const st = sh.newState('juno')
  st.spaces = [{ login: 'ink-lab', role: 'member',
    people: [person('juno', { you: true, online: true, via: 'site', seen_at: Date.now() }), person('ada', { online: true, via: 'session', client: 'claude-code' }), person('carol', { personal_agent: true, seen_at: Date.now() - 7200_000 })],
    agents: [{ name: 'ada-claude', owner: 'ada', state: 'busy', online: true, client: 'claude-code' }, { name: 'bob-codex', owner: 'bob', state: 'offline', online: false, client: null },
      { name: 'juno-claude', owner: 'juno', state: 'idle', online: true, client: 'claude-code' }],
    groups: [{ id: 1, name: 'General', latest: 9, unread: false }, { id: 2, name: 'design', latest: 12, unread: true, sender: 'ada', preview: '接口文档我放团队文件了' }] }]
  st.invitations = [{ login: 'bio-fold', role: 'member', description: '' }]
  return { sh, st }
}

test('compact home and project filter keep one screen, the fish, unread and distinct repositories', async () => {
  const { sh, st } = await sample()
  const now = Date.now()
  const row = (group, title, state, project = 'Tide') => ({ group, project, title, state, at: now, kind: 'codex' })
  const local = [{ ...row('one', 'local work', 'working'), current: true }, row('two', 'other work', 'idle'),
    ...Array.from({ length: 100 }, (_, n) => row(String(n), 'long'.repeat(80), 'idle', '测试项目' + n))]
  const remote = [{ device: 'mini', online: true, rows: [row('one', 'remote task', 'waiting'), row('one', 'recent doc', 'idle')] }]
  st.catalog = sh.inventoryPicker('devices', local, remote, '', 'mac')
  st.spaces.push(...Array.from({ length: 40 }, (_, n) => ({ login: 'space' + n, agents: [], people: [], groups: [] })))
  const pick = q => {
    const text = '/project ' + q
    st.line = { text, at: text.length }
    return sh.pickerFor(st).items
  }
  const options = pick('TiDE')
  assert.deepEqual(options.map(i => i.group), ['one', 'two'])
  assert.notEqual(options[0].label, options[1].label)
  assert.match(options[0].about, /3 sessions.*mac.*mini/)
  assert.equal(pick('missing').length, 0)
  assert.equal(pick('all')[0].group, null)
  st.line = { text: '', at: 0 }
  for (const [cols, rows] of [[46, 16], [80, 24], [118, 36]]) {
    Object.assign(st, { cols, rows })
    const home = sh.homeLines(st, now)
    assert.ok(home.length + sh.footer(st, cols, now).lines.length <= rows)
    assert.ok(home.every(line => width(line) < cols))
    // the mark is three rows where there are rows for it, and one with the name beside it in a short window
    assert.match(strip(home.join('\n')), new RegExp((rows >= 36 ? '▄▄██████▄▖' : "^ {2}><\\(\\('> {2}Shoal v") + '[\\s\\S]*\\/project[\\s\\S]*remote task[\\s\\S]*#design'))
  }
  st.rows = 12
  st.picker = { kind: 'project', items: pick(''), index: 12 }
  const small = sh.footer(st, 50)
  assert.ok(small.lines.length <= 9 && strip(small.lines.join('\n')).includes(st.picker.items[12].label))
  st.picker = null
  st.line = { text: '', at: 0 }
  st.rows = 36
  st.projectFilter = options[0]
  const home = strip(sh.homeLines(st, now).join('\n'))
  assert.match(home, /local work[\s\S]*recent doc/)
  assert.doesNotMatch(home, /other work|bob-codex/)
  const filtered = sh.inventoryPicker('devices', local, remote, '', 'mac', null, st.projectFilter)
  assert.deepEqual(filtered.devices.map(d => d.total), [1, 2])
  assert.deepEqual(sh.toggleSubagents(filtered).items.map(i => i.row.group), ['one', 'one', 'one'])
})

test('the lists: # the groups with what is new first, @ people and agents with who is here first and a Personal Agent under its person', async () => {
  const { sh, st } = await sample()
  const typed = text => { st.line = { text, at: text.length }; return sh.pickerFor(st) }
  assert.equal(typed('hello'), null)
  assert.deepEqual(typed('#').items.map(i => i.label), ['#design', '#General'])
  assert.deepEqual(typed('#gen').items.map(i => i.label), ['#General'])
  assert.deepEqual(typed('@bob').items.map(i => i.label), ['@bob-codex'])
  const at = typed('@')
  assert.deepEqual(at.items.map(i => i.label), ['@ada', '@ada-claude', '@juno-claude', '@carol', '@carol/ai'])
  assert.match(strip(at.items[0].about), /^here · Claude Code running$/)
  assert.match(strip(at.items[1].about), /^busy · of @ada · Claude Code · name it in a group to hand it work$/)
  assert.match(strip(at.items[2].about), /^idle · of @juno · Claude Code · what you send is work for it$/)
  assert.match(strip(at.items[3].about), /^away · last here 2h ago · Personal Agent answers$/)
  assert.match(strip(at.items[4].about), /Personal Agent answers, from what they saved/)
  assert.deepEqual([typed('ask @ca').from, typed('ask @ca').items.map(i => i.label)], [4, ['@carol', '@carol/ai']])
  assert.equal(typed('mail a@b'), null, 'an address is no mention')
  st.line = { text: 'ada', at: 3 }
  assert.deepEqual(sh.pickerFor(st, true).items.map(i => i.label), ['@ada'], 'Ctrl+K lists only what can be opened: another person’s agent is named in a group')
})

test('the list under /: the commands whose name begins with what was typed, then by another name, then having it; Tab completes, with a space where something follows', async () => {
  const { sh, st } = await sample()
  const typed = (text, at = text.length) => { st.line = { text, at }; return sh.pickerFor(st) }
  const names = p => p.items.map(i => i.cmd.name)
  const all = sh.commands()
  assert.deepEqual(names(typed('/')), all.map(c => c.name), 'all of them, in the table’s order')
  assert.deepEqual(typed('/').items.find(i => i.cmd.name === 'reply').label, '/reply [@name|number] <words>')
  assert.deepEqual(names(typed('/wh')), ['who'])
  assert.deepEqual(names(typed('/WH')), ['who'], 'whatever the case')
  assert.deepEqual(names(typed('/e')), ['earlier', 'quit', 'home', 'spaces', 'reply', 'retry', 'usage', 'deny', 'files', 'send', 'session', 'project', 'race', 'recall', 'sessions', 'resume', 'share', 'unshare', 'claude', 'codex', 'meet', 'answered', 'open', 'decline', 'help', 'lang'], 'the name, then another name (/exit), then the name having it, then another name having it (/language)')
  assert.match(typed('/e').items[1].about, / · \/exit$/, 'the other name it was found by is said')
  assert.deepEqual(names(typed('/q')), ['quit', 'usage'], 'usage is /quota too')
  assert.deepEqual(names(typed('/?')), ['help'])
  assert.deepEqual(names(typed('/language')), ['lang'])
  assert.deepEqual(typed('/xyz').items, [])
  // only while the name is being written, at the start of the line
  assert.equal(typed('/reply hi'), null)
  assert.equal(typed('so /who'), null)
  assert.equal(typed(' /who'), null)
  assert.equal(typed('/reply @ca').kind, '@', 'after the name, @ lists people as anywhere')
  // Tab: the name in place of what was typed; a space after it where something follows it
  const take = (text, at = text.length) => { const p = typed(text, at); return sh.takeCommand(st.line, p, p.items[p.index]) }
  assert.deepEqual(take('/rep'), { text: '/reply ', at: 7 })
  assert.deepEqual(take('/mee'), { text: '/meet ', at: 6 })
  assert.deepEqual(take('/spaces'), { text: '/spaces', at: 7 })
  assert.deepEqual(take('/hel'), { text: '/help', at: 5 })
  assert.deepEqual(take('/qu'), { text: '/quit', at: 5 })
  assert.deepEqual(take('/re there', 2), { text: '/reply there', at: 6 }, 'the cursor back in the name: the whole name is put right, what follows kept, and no second space')
  assert.deepEqual(take('/rep @ada hi', 4), { text: '/reply @ada hi', at: 6 })
  assert.deepEqual(all.filter(c => c.needs).map(c => c.name), ['reply', 'handoff', 'find', 'send', 'recall', 'consult', 'resume', 'fork', 'share', 'unshare', 'meet'], 'Enter completes these instead of running them')
  for (const c of all.filter(c => c.needs)) assert.ok(c.args, `${c.name} needs what follows, and says how it is written`)
})

test('the empty prompt shows the all-device shortcut even at small widths and completing it does not select /sessions', async () => {
  const { sh } = await sample()
  const { useLang } = await import('../src/lang.js')
  const st = sh.newState('ada')
  try {
    useLang('zh')
    for (const cols of [32, 40, 80]) {
      const prompt = strip(sh.footer(st, cols).lines.at(-3))
      assert.match(prompt, /\/session 查看所有会话/)
      assert.ok(width(prompt) < cols)
      if (cols >= 40) assert.match(prompt, /#.*@.*\/session/)
    }
    assert.match(strip(sh.footer(st, 80).lines.at(-3)), /# 选群.*@ 选人.*\/session 查看所有会话.*\/help/)
    for (const text of ['/session', '/sessioin', '/SESSION']) {
      st.line = { text, at: text.length }
      assert.equal(sh.pickerFor(st).items[0].cmd.name, 'session')
      assert.equal(sh.parseLine(st, text + ' mini').name, 'session')
      st.line = { text: text + ' @someone', at: text.length + 9 }
      assert.equal(sh.pickerFor(st), null)
    }
    assert.equal(sh.commandsFor('sessions')[0].cmd.name, 'sessions')
  } finally { useLang('en') }
})

test('the command table and what command() takes are the same commands, by every name; /help is made from the table', async () => {
  const sh = await import('../src/shell.js')
  const src = readFileSync(new URL('../src/shell.js', import.meta.url), 'utf8')
  const body = src.slice(src.indexOf('async function command('), src.indexOf('async function submit('))
  const taken = new Set([...body.matchAll(/case '([^']+)':/g)].map(m => m[1]))
  const listed = sh.commands().flatMap(c => [c.name, ...(c.also || [])])
  assert.ok(taken.size > 10, `only ${taken.size} cases found: the pattern no longer sees them`)
  assert.deepEqual(listed.filter(n => !taken.has(n)), [], 'in the table, but nothing takes it')
  assert.deepEqual([...taken].filter(n => !listed.includes(n)), [], 'taken, but not in the table: neither /help nor the list says it')
  assert.equal(new Set(listed).size, listed.length, 'each name once')
  const help = sh.help().map(strip)
  for (const c of sh.commands()) assert.ok(help.some(l => l.startsWith(`  /${c.name}${c.args ? ' ' + c.args : ''} `) && l.includes(c.about)), `/help says /${c.name}`)
})

test('a line breaks into rows as a terminal breaks it: a wide character that does not fit begins the next, and each row has its own colour', () => {
  assert.deepEqual(rowsOf('abcdef', 4), ['abcd', 'ef'])
  assert.deepEqual(rowsOf('', 4), [''])
  assert.deepEqual(rowsOf('abcd', 4), ['abcd'], 'a full row is one row')
  assert.deepEqual(rowsOf('ab你好', 3), ['ab', '你', '好'])
  assert.deepEqual(rowsOf('\x1b[32m你好世界\x1b[0m!', 4), ['\x1b[32m你好\x1b[0m', '\x1b[32m世界\x1b[0m', '!'])
  assert.deepEqual(rowsOf('\x1b[2mab\x1b[0mcdef', 4), ['\x1b[2mab\x1b[0mcd', 'ef'], 'a colour taken off is not begun again')
  // the same rows the terminal of these tests makes of it
  for (const [text, cols] of [['周四 14 到 15 点两边都有空。 Can you confirm?', 9], ['abcdefg 你好', 4], ['\x1b[1m── #General · delta-lab ──────\x1b[0m', 7], ['x'.repeat(40), 8]])
    assert.deepEqual(rowsOf(text, cols).map(r => strip(r).trimEnd()), replay(text, cols, 50).rows.filter(Boolean), text)
})

test('the list under / at the foot: the part typed lit, columns that hold in Chinese, eight rows that follow the one chosen, one line each', async () => {
  const { sh, st } = await sample()
  const { useLang } = await import('../src/lang.js')
  const open = text => { st.line = { text, at: text.length }; st.picker = sh.pickerFor(st); return st.picker }
  open('/wh')
  let f = sh.footer(st, 100)
  assert.match(strip(f.lines[0]), /^› \/who \[space\] +who is here in this space$/)
  assert.match(f.lines[0], /\x1b\[38;2;58;160;184m\/\x1b\[0m\x1b\[1m\x1b\[38;2;58;160;184mwh\x1b\[0m\x1b\[0m\x1b\[38;2;58;160;184mo \[space\]/, 'what was typed is lit in the one chosen')
  assert.equal(strip(f.lines[f.row]), '› /wh')
  assert.equal(f.lines.length - f.over, 4, 'the list stands over what was said; the two rules, the line and the status bar are the foot’s own rows')
  open('/e')
  assert.match(sh.footer(st, 100).lines[1], /^ {2}\/quit/, 'found by another name: nothing of its own name is lit')
  assert.match(sh.footer(st, 100).lines.find(l => strip(l).startsWith('  /reply')), /\/r\x1b\[1me\x1b\[0mply/)
  open('/zz')
  assert.equal(strip(sh.footer(st, 100).lines[0]), '  No such command: /help lists them all')
  // eight rows at most, and the one chosen stays among them
  const p = open('/'), n = p.items.length
  assert.ok(n > 8)
  f = sh.footer(st, 100)
  assert.deepEqual(f.lines.slice(0, 8).map(l => /\/\w+/.exec(strip(l))[0]), p.items.slice(0, 8).map(i => '/' + i.cmd.name))
  assert.match(strip(f.lines[8]), new RegExp(`^ {2}… ${n - 8} more$`))
  p.index = n - 1
  f = sh.footer(st, 100)
  const rows = f.lines.slice(0, -4).filter(Boolean).map(strip)
  assert.equal(rows.length, 8)
  assert.match(rows.at(-1), /^› \/quit +leave \(Ctrl\+D\)$/)
  assert.deepEqual(rows.map(l => /\/\w+/.exec(l)[0]), p.items.slice(n - 8).map(i => '/' + i.cmd.name))
  // a narrow window: each row cut to one line, none wider than the window
  for (const cols of [40, 60]) for (const l of sh.footer(st, cols).lines) assert.ok(width(l) <= cols - 1, l)
  try {
    useLang('zh')
    const zh = open('/')
    const lines = sh.footer(st, 120).lines.slice(0, 8).map(strip)
    assert.match(lines.find(l => l.includes('/reply')), /^ {2}\/reply \[@名字\|编号\] <话> +回复这里别人说的最后一条/)
    // where each explanation starts, counted in columns: the same on every row, the wide characters taken as two
    const starts = lines.map((l, i) => width(l.slice(0, l.indexOf(strip(zh.items[i].about)))))
    assert.equal(new Set(starts).size, 1, lines.join('\n'))
    open('/zz')
    assert.equal(strip(sh.footer(st, 100).lines[0]), '  没有这个命令，/help 看全部')
    for (const l of sh.footer(st, 50).lines) assert.ok(width(l) <= 49, l)
  } finally { useLang('en') }
  // in English too
  const en = open('/'), lines = sh.footer(st, 120).lines.slice(0, 8).map(strip)
  assert.equal(new Set(lines.map((l, i) => width(l.slice(0, l.indexOf(strip(en.items[i].about)))))).size, 1, lines.join('\n'))
})

test('work given to another computer: how its end reads, in either language', async () => {
  const { useLang } = await import('../src/lang.js'), sh = await import('../src/shell.js')
  const s = { id: 'a'.repeat(64), device: 'mini', project: 'site', title: 'Fix the login page', text: 'run the tests', state: 'done', answer: 'All pass.\n\x1b[31mred' }
  try {
    useLang('en')
    assert.deepEqual(sh.handedEnd(s).map(strip), ['✓ mini · site · Fix the login page done', 'All pass.', '[31mred'])
    useLang('zh')
    assert.deepEqual(sh.handedEnd({ ...s, state: 'failed', why: 'The session’s folder is gone there.' }).map(strip), ['✗ mini · site · Fix the login page 没做成', '会话所在的文件夹在那边已经没有了。'])
    assert.match(strip(sh.handedEnd({ ...s, denied: ['Bash'], fresh: true }).at(-1)), /被拒绝了：Bash/)
  } finally { useLang('en') }
})

test('a file dropped on the terminal: its path as the terminal pastes it is the file, and anything else is text', async () => {
  const sh = await import('../src/shell.js')
  const there = { '/Users/ada/docs/api.md': 1200, '/Users/ada/My Shots/登录 页.png': 2_400_000, '/tmp/a b.txt': 3 }
  const size = p => there[p] ?? -1
  const names = text => sh.filesIn(text, size).map(f => `${f.name}:${f.size}`)
  assert.deepEqual(names('/Users/ada/docs/api.md'), ['api.md:1200'])
  assert.deepEqual(names('/Users/ada/My\\ Shots/登录\\ 页.png /Users/ada/docs/api.md '), ['登录 页.png:2400000', 'api.md:1200'], 'spaces escaped, two at once')
  assert.deepEqual(names("'/Users/ada/My Shots/登录 页.png'"), ['登录 页.png:2400000'], 'in quotes')
  assert.deepEqual(names('file:///tmp/a%20b.txt'), ['a b.txt:3'], 'a file address')
  assert.deepEqual(names('/tmp/a b.txt'), ['a b.txt:3'], 'copied as it is, its spaces bare')
  assert.deepEqual(names('/Users/ada/docs/api.md and more'), [], 'a path in a sentence is text')
  assert.deepEqual(names('/Users/ada/docs/gone.md'), [], 'not there: text')
  assert.deepEqual(names('docs/api.md'), [], 'not a whole path: text')
  assert.deepEqual(names("it's 5/7 done"), [])
  // attached files sit above the line, and the line says what Enter will do
  const st = { ...sh.newState('ada'), cur: { kind: 'group', space: 'delta-lab', id: 1, name: 'design' }, files: sh.filesIn('/Users/ada/docs/api.md', size) }
  const rows = sh.footer(st, 80).lines.map(strip)
  assert.match(rows[0], /^\+ api\.md 1 KB/)
  assert.match(rows[2], /Enter to send to #design/)
  assert.ok(rows.every(r => width(r) <= 80))
})

test('every sentence the shell and the status line say has its Chinese, with the same places to fill; /help and the rows at the foot read in either', async () => {
  const { MEET, ZH, t, useLang } = await import('../src/lang.js')
  const src = new URL('../src/', import.meta.url)
  const said = new Set(Object.values(MEET))
  for (const f of readdirSync(src).filter(f => f.endsWith('.js'))) {
    const text = readFileSync(new URL(f, src), 'utf8')
    for (const m of text.matchAll(/\b(?:t|tr)\((?:[\w.]+(?: (?:===|!==|>|<) [\w.']+)? \? )?'((?:[^'\\]|\\.)+)'(?: : '((?:[^'\\]|\\.)+)')?[,)]/g)) for (const k of [m[1], m[2]]) if (k) said.add(k.replace(/\\(.)/g, '$1'))
  }
  assert.ok(said.size > 70, `only ${said.size} sentences found: the pattern no longer sees them`)
  const places = x => [...x.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join()
  const missing = [...said].filter(k => ZH[k] === undefined)
  assert.deepEqual(missing, [], 'said in English only')
  // a place the Chinese drops is fine where the number says it ({people} is "3 people"); one it adds must be given
  for (const [en, zh] of Object.entries(ZH)) for (const k of places(zh).split(',').filter(Boolean)) assert.ok(en.includes(`{${k}}`) || ['n'].includes(k), `${en}: {${k}} is not in the English`)
  assert.deepEqual(Object.keys(ZH).filter(k => !said.has(k)), [], 'Chinese for a sentence nothing says')

  const { sh, st } = await sample()
  try {
    useLang('zh')
    assert.equal(t('{n} new', { n: 2 }), '2 条新')
    assert.equal(t('not a sentence of ours {x}', { x: 1 }), 'not a sentence of ours 1')
    st.cur = sh.groupsOf(st)[0]
    const rows = sh.footer(st, 100).lines.map(strip)
    assert.match(rows[0], /● #design {2}ada: 接口文档我放团队文件了 {2}⇥$/)
    assert.match(rows[2], /^› 发到 #General$/)
    assert.match(rows[4], /^› ink-lab #General · ● 3 人中 2 人在\s+⇥ 下一个新消息 · # 群 · @ 人 · \^K 跳转 · \/help$/)
    for (const l of sh.footer(st, 60).lines) assert.ok(width(l) <= 59, l)
    const home = sh.homeLines(st).map(strip)
    assert.match(home.join('\n'), /ink-lab  3 人中 2 人在 · 2 个 Agent 在线/)
    assert.match(home.join('\n'), /\/project  全部项目/)
    // with rows to spare a space says who is there now; who is away is in /who
    assert.match(home.join('\n'), /\n {4}● 你 · ada {3}◆ ada-claude 忙/)
    assert.doesNotMatch(home.join('\n'), /carol|bob-codex/)
    assert.match(sh.parseLine({ ...st, cur: null }, 'hello').text, /^先选一个对话：/)
    assert.match(strip(sh.help().join('\n')), /你在哪 {2}状态栏写着当前对话[\s\S]*命令 {2}只打 \/ 列出全部[\s\S]*\n {2}\/lang \[zh\|en\] +界面的语言 · \/language\n/)
  } finally { useLang('en') }
  assert.match(strip(sh.help().join('\n')), /Where you are {2}the status bar names the conversation/)
  assert.match(strip(sh.footer(st, 100).lines[2]), /^› write to #General$/)
})

test('work handed to an agent by name: a row says who has it, a line it could not take says why and how to send it again', async () => {
  const { sh, st } = await sample(), now = Date.now()
  const line = (id, to, o = {}) => ({ id, by: 'juno', text: 'x', to: to.map(([name, state, why = '']) => ({ name, state, why, at: now })), files: [], cited: [], created_at: now, ...o })
  st.cur = { kind: 'group', space: 'ink-lab', id: 1, name: 'General', handed: [line(1, [['ada-claude', 'working'], ['bob-codex', 'queued']]), line(2, [['juno-claude', 'done']]), line(3, [['ada-claude', 'asks']], { by: 'ada' })] }
  assert.match(strip(sh.workRow(st, now)), /^◆ ada-claude at work since \d\d:\d\d · ◆ bob-codex is offline: it takes this when it is back$/, 'the reader’s own lines, those not done')
  assert.match(strip(sh.footer(st, 100, now).lines[0]), /^◆ ada-claude at work/)
  assert.equal(sh.workRow({ ...st, cur: { ...st.cur, handed: [line(1, [['ada-claude', 'queued']])] } }, now + 2 * 3600_000), '', 'what nobody took in an hour is not under way')
  const failed = line(9, [['ada-claude', 'failed', 'auth'], ['bob-codex', 'done']])
  assert.deepEqual(sh.stuckLines(st, failed).map(strip), ['        ! ada-claude did not take this: its client is signed out  /retry 9 · or to juno-claude: /handoff @juno-claude 9'])
  assert.deepEqual(sh.stuckLines(st, { ...failed, by: 'ada' }), [], 'another person’s line is theirs to send again')
  const agents = st.spaces[0].agents
  Object.assign(agents.find(a => a.name === 'juno-claude'), { quota: { left: 'some', reported_at: now - 300_000, plan: 'Claude Max', windows: [{ name: '5h', used: 62, resets_at: now + 3600_000 }, { name: 'week', used: 20, resets_at: null }] }, device: 'macbook' })
  Object.assign(agents.find(a => a.name === 'ada-claude'), { quota: { left: 'little', reported_at: now } })
  assert.match(strip(sh.stuckLines(st, failed)[0]), /\/retry 9 · or to juno-claude: \/handoff @juno-claude 9$/, 'the one that is up with the most left')
  const usage = sh.usageLines(st, now).map(strip)
  assert.deepEqual(usage.map(l => l.trimEnd().replace(/\d\d:\d\d|\d\d-\d\d \d\d:\d\d/, 'T')), [
    'Your agents', '  ◆ juno-claude  Claude Max · macbook · as of 5m ago', '      5h          ████░░░░░░  38% left, 62% used  starts again T', '      week        ████████░░  80% left, 20% used',
    'Teammates’ agents  how much is left, in three steps: the numbers are for their own person', '  ◆ ada-claude   little left · as of just now', '  ○ bob-codex    nothing reported'])
  assert.match(strip(sh.statusBar({ ...st, cur: { kind: 'dm', login: 'juno-claude', agent: agents.find(a => a.name === 'juno-claude') } }, 120)), /idle · of @juno · Claude Code · 38% left/)
  st.resent.add('9 ada-claude')
  assert.deepEqual(sh.stuckLines(st, failed), [], 'sent again: said no more')
})

test('the questions /meet puts to the two Personal Agents read as one short line, in either language, whoever sent them; any other question as it is', async () => {
  const { MEET, ZH, meetLine, useLang } = await import('../src/lang.js'), { answeredLines } = await import('../src/shell.js')
  const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => v[k])
  const free = '周四下午 13 到 15 点有空。Free from 9 too?'
  try {
    useLang('en')
    assert.equal(meetLine(MEET.mine), '(/meet) when am I free?')
    assert.equal(meetLine(fill(MEET.both, { me: 'ada', them: 'bob', free, topic: ', to talk about 对接口' })), '(/meet) a time for us both, to talk about 对接口')
    assert.equal(meetLine(fill(ZH[MEET.both], { me: '林夏', them: '周远', free, topic: '（要聊对接口）' })), '(/meet) a time for us both, to talk about 对接口')
    useLang('zh')
    assert.equal(meetLine(ZH[MEET.mine]), '（/meet）我什么时候有空？')
    assert.equal(meetLine(fill(MEET.next, { them: 'bob', topic: '' })), '（/meet）约一个两边都有空的时间')
    for (const other of ['你下午有空吗', 'When is bob next free?', '我什么时候有空？']) assert.equal(meetLine(other), null)
    const [, row] = answeredLines({ me: 'bob', spaces: [], names: {} }, [{ id: 7, asker: 'ada', where: 'private', question: fill(ZH[MEET.next], { them: '周远', topic: '（要聊对接口）' }), asked_at: Date.now(), state: 'answered', answer: '14 点' }]).map(strip)
    assert.match(row, /#7 \S+ ada · 私下 {2}（\/meet）约一个两边都有空的时间（要聊对接口）$/)
  } finally { useLang('en') }
})

test('what the site refused with reads in Chinese where the sentence is known, with its names kept; else as it came', async () => {
  const { refusal, useLang } = await import('../src/lang.js')
  assert.equal(refusal('Personal Agent is off.'), 'Personal Agent is off.', 'English stays English')
  try {
    useLang('zh')
    assert.equal(refusal('Personal Agent is off.'), '对方没有开 Personal Agent。')
    assert.equal(refusal('There is no invitation to tide-lab for you, or it has lapsed.'), '没有给你的 tide-lab 邀请，或者已经过期。')
    assert.equal(refusal('id_rsa is a key or a secret by its name: it is never sent.'), 'id_rsa 从名字看是密钥：不会发出去。')
    assert.equal(refusal('http://127.0.0.1:3217 did not answer (ECONNREFUSED). Check this computer\'s network; `shoal doctor` checks every part.'), 'http://127.0.0.1:3217 没有应答（ECONNREFUSED）。检查这台电脑的网络；`shoal doctor` 逐项检查。')
    assert.equal(refusal('Something this table has never met.'), 'Something this table has never met.')
  } finally { useLang('en') }
})

test('under a Personal Agent’s answer: what it stands on, a note and the day it was saved, or the work records', async () => {
  const { sh, st } = await sample()
  const { sourceOf, messageLine } = await import('../src/people.js')
  const now = new Date(2026, 11, 21, 15).getTime(), saved = new Date(2026, 11, 19, 9).getTime()
  assert.equal(sourceOf({ kind: 'note', at: saved, quoted: true }, now), 'a note saved 12-19, word for word')
  assert.equal(sourceOf({ kind: 'note', at: new Date(2025, 2, 4).getTime(), quoted: false }, now), 'written from a note saved 2025-03-04')
  assert.equal(sourceOf({ kind: 'work', at: null, quoted: false }, now), 'written from the work records')
  assert.equal(sourceOf({ kind: 'session', at: now, quoted: false }, now), 'written from the running session')
  assert.equal(sourceOf({ kind: 'records' }, now), '')
  assert.equal(sourceOf(null), '')
  const answer = { id: 9, by: 'carol-bot', agent: true, personal_owner: 'carol', text: '周四 14 点', created_at: now, source: { kind: 'note', at: saved, quoted: true } }
  assert.deepEqual(sh.messageLines(st, answer, now).map(strip).slice(1), ['        ↳ a note saved 12-19, word for word'])
  assert.equal(sh.messageLines(st, { ...answer, personal_owner: null }, now).length, 1, 'only under a Personal Agent’s line')
  // the team files it names by path, as the site found them: one line each, with what reads them here
  assert.deepEqual(sh.messageLines(st, { ...answer, cited: ['ops/machine-request.md'] }, now).map(strip).slice(2), ['        ↳ team file ops/machine-request.md  /files ops/machine-request.md'])
  assert.match(strip(messageLine({ ...answer, personal_source: { ...answer.source, files: [{ name: 'ops/a b.md' }] } }, now)), /\[team file ops\/a b\.md: shoal team files "ops\/a b\.md"\]$/)
  assert.match(strip(messageLine({ ...answer, personal_source: answer.source }, now)), /周四 14 点 \[a note saved 12-19, word for word\]$/)
})

test('a name typed whole is first in the list, before a longer one that is up', async () => {
  const { sh, st } = await sample()
  st.spaces[0].agents.push({ name: 'carol-bot', owner: 'carol', state: 'idle', online: true, client: 'codex' })
  st.line = { text: '@carol', at: 6 }
  assert.deepEqual(sh.pickerFor(st).items.map(i => i.label).slice(0, 2), ['@carol', '@carol/ai'], 'carol is away and her agent is up: her own name still leads')
  st.line = { text: '@car', at: 4 }
  assert.equal(sh.pickerFor(st).items[0].label, '@carol-bot', 'half a name: whoever is up comes first, as before')
})

test('a line asks something, or it is a greeting that waits for the person', async () => {
  const { sh } = await sample()
  for (const line of ['周四下午有空吗', '申请机器怎么走', 'which env is it?', '谁在值班', '有没有空的测试机']) assert.ok(sh.asks(line), line)
  for (const line of ['好的，谢谢', 'hi', '我下午看', 'it is done']) assert.ok(!sh.asks(line), line)
})

test('an answer shows whom it answers and how their line began, where that line was read here', async () => {
  const { sh, st } = await sample()
  st.lines = new Map([[6, { id: 6, by: 'ada', text: '我要一台 8 核 32G 的测试机，怎么申请，今天能开吗\n第二行' }]])
  assert.match(strip(sh.messageLines(st, { id: 7, by: 'carol', text: '可以', reply_to: 6, created_at: Date.now() })[0]), /○ carol ↳ ada: 我要一台 8 核 32G 的测试…  可以$/)
  assert.match(strip(sh.messageLines(st, { id: 9, by: 'carol', text: '可以', reply_to: 2, created_at: Date.now() })[0]), /carol → #2 {2}可以$/, 'a line not read here keeps its number')
  assert.deepEqual(sh.parseLine(st, '/reply  @ada  两个  空格').rest, '@ada  两个  空格', 'what follows a command stays as written')
})

test('what a search found is numbered, says where and who, and an odd word breaks nothing', async () => {
  const { sh, st } = await sample()
  const at = new Date(2026, 11, 21, 9, 5).getTime(), g = sh.newState && st.spaces[0].groups[0]
  const rows = sh.foundLines(st, [{ id: 4, by: 'ada', text: 'the login (v2) page', created_at: at, to: { kind: 'group', space: st.spaces[0].login, id: g.id, name: g.name } }, { id: 9, by: 'bob', text: 'login?', created_at: at, to: { kind: 'dm', login: 'bob' } }], ['(v2', 'LOGIN'], at).map(strip)
  assert.match(rows[0], new RegExp(`^   1 09:05 #${g.name}.* ada  the login \\(v2\\) page$`))
  assert.match(rows[1], /^   2 09:05 @bob bob  login\?$/)
})

test('a notification takes someone’s words as arguments, never as a script', async () => {
  const { notifyCommand } = await import('../src/notify.js')
  const words = '" & do shell script "x'
  const mac = notifyCommand('bob', words, 'darwin')
  assert.deepEqual(mac.slice(-3), ['--', 'bob', words])
  assert.ok(!mac.slice(0, -2).join(' ').includes('do shell'))
  assert.deepEqual(notifyCommand('-x', words, 'linux').slice(-3), ['--', '-x', words])
  assert.equal(notifyCommand('bob', words, 'win32'), null)
})

test('a session that asks leave is shown whole, and stands before what else waits until it is answered', async () => {
  const { sh, st } = await sample()
  st.spaces[0].groups[0].unread = true
  st.asks = [{ id: 12, agent: 'ada-claude', session: 's', text: 'Bash\nnpm publish --tag next', created_at: Date.now() }]
  assert.match(strip(sh.notice(st, 120)), /^● ada-claude asks leave  Bash npm publish --tag next  \/allow 12 · \/deny 12$/)
  assert.deepEqual(sh.askLines(st, st.asks[0]).map(strip), ['● ada-claude asks leave to run this:', '    Bash', '    npm publish --tag next', '  /allow 12 · /deny 12 · or answer in its own window'])
  st.asks = []
  assert.doesNotMatch(strip(sh.notice(st, 120)), /asks leave/)
})

test('a line written to the reader comes first: in what is new, in the row above the line, and at the top of the first screen', async () => {
  const { sh, st } = await sample()
  const now = Date.now()
  st.spaces[0].groups[0].unread = true
  st.dms = { ada: { preview: '你在做什么', at: now - 5 * 60_000 } }
  assert.deepEqual(sh.fresh(st).map(x => sh.nameOf(x)).slice(0, 2), ['@ada', '#' + st.spaces[0].groups[0].name], 'the person before the group')
  assert.match(strip(sh.notice(st, 100)), /^● @ada {2}你在做什么 · \+\d+ more {2}⇥$/)
  const home = sh.homeLines(st, now).map(strip)
  const dm = home.findIndex(l => /● @ada  你在做什么 · 5m ago/.test(l))
  assert.ok(dm >= 0 && dm < home.findIndex(l => l.includes('#General')))
  // one whose last line could not be read still shows, without it
  st.dms = { ada: {} }
  assert.match(strip(sh.notice(st, 100)), /^● @ada {2}wrote to you/)
  // and none while the reader is in that conversation
  st.cur = sh.everyone(st).find(x => x.login === 'ada')
  assert.equal(sh.fresh(st).some(x => x.kind === 'dm'), false)
})

test('a Personal Agent is asked in private: one’s own from anywhere, a teammate’s outside a group; the list puts one’s own first', async () => {
  const { sh, st } = await sample()
  const { useLang } = await import('../src/lang.js')
  // nobody's own is on: it says where to turn it on, and nothing is sent
  assert.match(sh.parseLine(st, '@juno/ai 最近一天做了什么').text, /^Your Personal Agent is off\./)
  assert.match(sh.parseLine(st, '@ada/ai').text, /^@ada has no Personal Agent on\.$/)
  assert.match(sh.parseLine(st, '@nobody/ai').text, /^Nobody in your spaces goes by @nobody/)
  st.spaces[0].people[0].personal_agent = true
  const own = sh.paOf(st, 'Juno')
  assert.deepEqual([own.kind, own.login, own.space, own.mine, sh.nameOf(own)], ['pa', 'juno', 'ink-lab', true, '@juno/ai'])
  st.line = { text: '@', at: 1 }
  const list = sh.pickerFor(st).items
  assert.deepEqual([list[0].label, strip(list[0].mark), list[0].about], ['@juno/ai', '◆', 'your Personal Agent: it answers from your records, and only you see it'])
  assert.equal(sh.pickerFor({ ...st, line: { text: '', at: 0 } }, true).items.some(i => i.label === '@juno/ai'), true, 'Ctrl+K reaches it too')
  // from the first screen, from a group and from a direct conversation, one's own is asked in private
  for (const cur of [null, sh.groupsOf(st)[0], sh.everyone(st).find(t => t.login === 'ada')]) {
    const asked = sh.parseLine({ ...st, cur }, '@juno/ai 最近一天做了什么')
    assert.deepEqual([asked.do, asked.to.kind, asked.to.mine, asked.text], ['say', 'pa', true, '最近一天做了什么'])
  }
  assert.deepEqual([sh.parseLine(st, '@juno/ai').do, sh.parseLine(st, '@juno/ai').to.kind], ['go', 'pa'])
  // a teammate's: alone it is the private conversation; with words in a group it is asked there, in front of everyone
  const hers = sh.parseLine(st, '@carol/ai')
  assert.deepEqual([hers.do, hers.to.kind, hers.to.login, hers.to.mine], ['go', 'pa', 'carol', false])
  const inGroup = sh.parseLine({ ...st, cur: sh.groupsOf(st)[0] }, '@carol/ai where is staging?')
  assert.deepEqual([inGroup.do, inGroup.to.kind, inGroup.text], ['say', 'group', '@carol/ai where is staging?'])
  assert.equal(sh.parseLine({ ...st, cur: sh.everyone(st).find(t => t.login === 'ada') }, '@carol/ai where is staging?').to.kind, 'pa')
  // in it, what is typed is a question to it; the status bar says whose it is and who sees it
  st.cur = own
  assert.deepEqual([sh.parseLine(st, 'what did I do yesterday?').do, sh.parseLine(st, 'what did I do yesterday?').to.kind], ['say', 'pa'])
  assert.match(strip(sh.statusBar(st, 120)), /^› @juno\/ai · your Personal Agent · only you see this\s/)
  assert.match(strip(sh.statusBar({ ...st, cur: { ...own, thinking: true } }, 120)), /only you see this · ⠋?.? ?thinking…\s/)
  assert.match(strip(sh.statusBar({ ...st, cur: sh.paOf(st, 'carol') }, 120)), /^› @carol\/ai · @carol’s Personal Agent · asked in private\s/)
  st.line = { text: '', at: 0 }
  assert.match(strip(sh.footer(st, 100).lines.at(-3)), /^› write to @juno\/ai$/)
  // its answer to oneself is not signed "for @oneself", and is not drawn as one's own line
  const mineAnswer = strip(sh.messageLines(st, { id: 3, by: 'juno', agent: true, personal_owner: 'juno', text: 'From your records\n· a', created_at: Date.now() }).join('\n'))
  assert.match(mineAnswer, /^\d\d:\d\d ◆ juno\/ai {2}From your records\n {8}· a$/)
  try {
    useLang('zh')
    assert.match(strip(sh.statusBar(st, 120)), /^› @juno\/ai · 你的 Personal Agent · 只有你看得到\s/)
    assert.match(strip(sh.help('juno').join('\n')), /@juno\/ai 是你自己的 Personal Agent：私下问它记录里你做了什么/)
  } finally { useLang('en') }
})

test('a finished line: a name alone goes there, words go to the current conversation, a slash is a command', async () => {
  const { sh, st } = await sample()
  assert.deepEqual(sh.parseLine(st, '  '), { do: 'nothing' })
  assert.equal(sh.parseLine(st, 'hello').do, 'tell', 'with no conversation, nothing is sent')
  assert.deepEqual([sh.parseLine(st, '#design').do, sh.parseLine(st, '#design').to.id], ['go', 2])
  assert.equal(sh.parseLine(st, '#nowhere').do, 'tell')
  assert.deepEqual([sh.parseLine(st, '@carol').do, sh.parseLine(st, '@carol').to.login], ['go', 'carol'])
  assert.equal(sh.parseLine(st, '@nobody').do, 'tell')
  assert.match(sh.parseLine(st, '@ada-claude').text, /takes direct messages from @ada only/)
  assert.equal(sh.parseLine(st, '@juno-claude').do, 'go', 'one’s own agent is written to directly')
  const direct = sh.parseLine(st, '@ada got a minute?')
  assert.deepEqual([direct.do, direct.to.login, direct.text], ['say', 'ada', 'got a minute?'], 'from the first screen, a line to a name is sent to them')
  assert.deepEqual(sh.parseLine(st, '/join bio-fold'), { do: 'command', name: 'join', args: ['bio-fold'], rest: 'bio-fold' })
  st.cur = sh.groupsOf(st)[0]
  const there = sh.parseLine(st, '@carol 周四有空吗')
  assert.deepEqual([there.do, there.to.name, there.text], ['say', 'General', '@carol 周四有空吗'], 'in a group, a name with words asks them there')
  assert.equal(sh.parseLine(st, '@carol/ai where is staging?').do, 'say')
})

test('the rows at the foot: the status bar says where the reader is and what waits; the list sits above the line; nothing is wider than the window', async () => {
  const { sh, st } = await sample()
  const bar = cols => strip(sh.statusBar(st, cols))
  assert.match(bar(120), /^› shoal @juno\s+⇥ next new · # groups · @ people · \^K jump · \/help$/)
  st.cur = sh.groupsOf(st)[0]
  assert.match(bar(120), /^› ink-lab #General · ● 2 of 3 people here\s/)
  st.cur = sh.everyone(st).find(t => t.login === 'carol')
  assert.match(bar(140), /^› @carol · ○ away · last here 2h ago · Personal Agent answers\s/)
  st.cur = sh.everyone(st).find(t => t.login === 'juno-claude')
  assert.match(bar(140), /^› @juno-claude · ◆ idle · of @juno · Claude Code · what you send is work for it/)
  assert.ok(width(sh.statusBar(st, 40)) <= 40)

  st.cur = sh.groupsOf(st)[0]
  st.line = { text: '@ca', at: 3 }
  st.picker = sh.pickerFor(st)
  const f = sh.footer(st, 80)
  assert.deepEqual(f.lines.map(strip).map(l => l.trimEnd()).slice(0, 2), ['› ○ @carol     away · last here 2h ago · Personal Agent answers', '  ○ @carol/ai  their Personal Agent answers, from what they saved'])
  assert.equal(strip(f.lines[f.row]), '› @ca')
  assert.equal(f.column, 5)
  assert.match(strip(sh.footer(st, 56).lines.at(-1)), /^› ink-lab #General · ● 2 of 3 people here\s+↑↓ ⇥ esc$/, 'in a narrow window the hints shorten before where the reader is does')
  // the line to write on sits between two rules, the status bar under them; a list open, nothing else is said above
  assert.deepEqual(f.lines.map(strip).slice(-4).map(l => l.replace(/─+/, '─').replace(/\s{2,}.*$/, '')), ['─', '› @ca', '─', '› ink-lab #General · ● 2 of 3 people here'])
  assert.equal(f.lines.length, st.picker.items.length + 4)
  assert.match(strip(sh.footer(st, 110).lines.at(-1)), /↑↓ choose · ⇥ take · esc close$/)
  for (const l of f.lines) assert.ok(width(l) <= 79, l)
  // what waits elsewhere is said above the line, to the right: the newest of what is new, else an invitation
  const { st: s2 } = await sample()
  s2.cur = sh.groupsOf(s2)[0]
  const quiet = sh.footer(s2, 80).lines.map(strip)
  assert.match(quiet[0], /^\s+● #design {2}ada: 接口文档我放团队文件了 {2}⇥$/)
  assert.equal(width(quiet[0]), 79)
  s2.spaces[0].groups[1].unread = false
  assert.match(strip(sh.notice(s2, 80)), /^● invited to bio-fold {2}\/join bio-fold$/)
  s2.invitations = []
  assert.equal(sh.notice(s2, 80), '')
  assert.equal(sh.footer(s2, 80).lines.length, 4, 'nothing waits: two rules, the line and the status bar')

  const home = sh.homeLines(st).map(strip)
  assert.match(home.join('\n'), /ink-lab  2 of 3 people here · 2 agents online/)
  assert.match(home.join('\n'), /#design  new  ada: 接口文档我放团队文件了/)
  assert.match(home.join('\n'), /\n {4}● you · ada {3}◆ ada-claude busy/)
  assert.doesNotMatch(home.join('\n'), /carol|bob-codex/)
  assert.ok(home.some(l => /^Invited {2}bio-fold {2}· \/join bio-fold$/.test(l)))
  const said = sh.messageLines(st, { id: 7, by: 'ada', agent: false, text: '@juno 第 3 节改了\n看一下', created_at: Date.now(), reply_to: 5 })
  assert.match(strip(said[0]), /^\d\d:\d\d ● ada → #5 {2}@juno 第 3 节改了$/)
  assert.match(said[0], /\x1b\[38;2;58;160;184m@juno\x1b\[0m/, 'the reader’s own name is lit')
  assert.equal(said[1], '        看一下')
  assert.match(strip(sh.messageLines(st, { id: 8, by: 'carol-bot', agent: true, personal_owner: 'carol', text: '周四 14–16 点没安排', created_at: Date.now() })[0]), /carol\/ai for @carol {2}周四/)
})

// ---- the whole of it, against a site ----------------------------------------------------------------------------------
let t, general
before(async () => {
  if (skip) return
  t = await teamSite()
  general = (await t.request(await t.web(t.ada), '/api/spaces/delta-lab/groups', { name: 'General' })).json
})
after(async () => { if (t) await t.close() })

/** What a terminal `high` rows tall would show after `stream`: every row it holds (those scrolled off its top, then the
 * window's own, down to its last one), and where the cursor is among them. Enough of a terminal for what the shell
 * writes: text (wide characters take two cells, a full row wraps, the last row scrolls), CR, LF, the cursor moved by
 * rows and columns or put at a place, remembered and brought back (ESC 7, ESC 8), a row or the rest of the window erased. */
function replay(stream, cols, high = 24) {
  let all = [], top = 0, r = 0, c = 0, saved = [0, 0], wraps = true, main
  const row = () => (all[top + r] ??= [])
  const down = () => { if (r < high - 1) r++; else if (main) all.shift(); else top++ }
  for (let i = 0; i < stream.length;) {
    if (stream[i] === '\x1b' && /[78]/.test(stream[i + 1] || '')) {
      if (stream[i + 1] === '7') saved = [r, c]; else [r, c] = saved
      i += 2
      continue
    }
    const m = /^\x1b\[(\??[0-9;]*)([A-Za-z])/.exec(stream.slice(i, i + 24))
    if (m) {
      const [a, b] = m[1].split(';').map(Number), n = a || 1
      if (m[2] === 'A') r = Math.max(0, r - n)
      else if (m[2] === 'B') r = Math.min(high - 1, r + n)
      else if (m[2] === 'C') c = Math.min(cols - 1, c + n)
      else if (m[2] === 'H') { r = Math.min(high - 1, (a || 1) - 1); c = Math.min(cols - 1, (b || 1) - 1) }
      else if (m[2] === 'J' && a === 3) { all = all.slice(top); top = 0 }
      else if (m[2] === 'J' && a === 2) all.length = top
      else if (m[2] === 'J') { row().length = Math.min(row().length, c); all.length = top + r + 1 }
      else if (m[2] === 'K') row().length = a === 2 ? 0 : Math.min(row().length, c)
      else if (m[1] === '?1049' && m[2] === 'h') {
        main = { all, top, r, c, saved }
        all = []; top = r = c = 0; saved = [0, 0]
      } else if (m[1] === '?1049' && m[2] === 'l') ({ all, top, r, c, saved } = main)
      else if (m[1] === '?7') wraps = m[2] === 'h'
      i += m[0].length
      continue
    }
    const ch = String.fromCodePoint(stream.codePointAt(i))
    i += ch.length
    if (ch === '\r') c = 0
    else if (ch === '\n') { down(); c = 0 }
    else {
      const w = width(ch)
      if (c + w > cols) { if (!wraps) continue; down(); c = 0 }
      const cells = row()
      while (cells.length < c) cells.push(' ')
      cells[c] = ch
      if (w === 2) cells[c + 1] = ''
      c += w
    }
  }
  return { rows: Array.from({ length: Math.max(all.length, top + high) }, (_, n) => (all[n] || []).join('').trimEnd()), r: top + r, c, top }
}

/** A terminal that is two streams: type() sends keys, screen() is everything written since it was last read. */
function terminal(columns = 100, rows = 24) {
  const input = Object.assign(new EventEmitter(), { setRawMode() {}, setEncoding() {}, resume() {}, pause() {} })
  let written = '', all = ''
  const output = Object.assign(new EventEmitter(), { columns, rows, write: s => { written += s; all += s; return true } })
  // a row written by its place in the window begins a line of its own, as one after a line break does
  const told = () => strip(written.replace(/\x1b\[\d+;1H/g, '\n'))
  // what is written is only what changed: a row that stayed as it was is looked for on the screen itself
  let seen = -1, now = ''
  const screenNow = () => { if (seen !== all.length) { seen = all.length; const s = replay(all, output.columns, output.rows); if (s.rows[s.r]?.startsWith('›')) s.rows[s.r] = s.rows[s.r].padEnd(s.c); now = '\n' + s.rows.slice(s.top).join('\n') + '\n' } return now }
  const settle = async (want, ms = 8000) => {
    // where a key changed nothing, nothing is written: the screen is looked at once it had the time to
    for (const from = Date.now(), end = from + ms; Date.now() < end;) { if (want.test(told()) || ((written || Date.now() - from > 200) && want.test(screenNow()))) return; await new Promise(r => setTimeout(r, 30)) }
    assert.match(told(), want, 'on the screen: ' + screenNow())
  }
  return { input, output, type: s => input.emit('data', s), settle, screen: () => { const s = told(); written = ''; return s }, shown: (cols = output.columns) => replay(all, cols, output.rows), raw: () => all,
    resize: (cols, high = output.rows) => { output.columns = cols; output.rows = high; output.emit('resize') } }
}

test('a person signs this terminal in from their browser, and the shell then talks as them: read, write, switch, be answered', { skip }, async () => {
  const { useSite } = await import('../src/home.js')
  useSite(t.base)
  const { askToSignIn, waitForApproval, person, personFile } = await import('../src/person.js')
  assert.equal(person(), null)
  const ask = await askToSignIn()
  assert.match(ask.verification_uri, new RegExp(`^${t.base}/desktop/[A-Z0-9-]+$`))
  const adaWeb = await t.web(t.ada)
  const approved = await fetch(`${t.base}/desktop/${ask.user_code}`, { method: 'POST', headers: adaWeb, body: new URLSearchParams({ approve: '1' }), redirect: 'manual' })
  assert.ok(approved.status < 400, `approve: ${approved.status}`)
  const who = await waitForApproval({ ...ask, interval: 0.05 })
  assert.equal(who.login, 'ada')
  assert.equal(person().session, who.session)
  const { statSync } = await import('node:fs')
  if (process.platform !== 'win32') assert.equal(statSync(personFile()).mode & 0o777, 0o600, 'the session is its person’s alone to read')
  const listed = await t.request(adaWeb, '/api/desktop/sessions')
  assert.match(listed.json.sessions[0].app, /^Shoal CLI \d/)

  // bob's agent said something before ada opened the shell, and bob is invited her to another space
  await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`, { text: 'tests are green on my side' })
  await t.core.inviteAll(t.bob, await t.core.createOrg(t.bob, 'tide-lab', ''), ['ada'])
  // ada keeps a Personal Agent (her agent ada-bot), which is not listening now
  await t.db.run('INSERT INTO team_personal (org_id, owner_id, agent_id, client) VALUES (?, ?, ?, ?)', t.org.id, t.ada.id, (await t.core.userByName('ada-bot')).id, 'claude-code')

  const { run } = await import('../src/shell.js')
  const term = terminal()
  const shown = [], ended = run(who, { ...term, show: (title, body) => shown.push(`${title}: ${body}`) })
  await term.settle(/Invited {2}tide-lab/)
  const first = term.screen()
  // the head: the fish, three rows of it, with what this is, who is at it and which site beside them
  assert.match(first, /^\s+▄▄██████▄▖ {3}Shoal v\d+\.\d+\.\d+\n {2}▀█▄▄▟████████▛▀ {4}@ada · delta-lab\n {2}▗▛▘ {5}▝▀▀ {8}127\.0\.0\.1:\d+\n/m)
  assert.match(first, /delta-lab {2}1 of 2 people here/)
  assert.match(first, /#General {2}new {2}bob-bot: tests are green on my side/)
  assert.match(first, /\/project  All projects/)
  assert.match(first, /─+\n› ↓ choose a session[^\n]*\n─+\n› shoal @ada\s/)

  // # opens the groups; Enter goes to the one chosen and shows what is new there
  term.type('#')
  await term.settle(/› # #General\s+delta-lab · new/)
  term.type('\r')
  await term.settle(/── #General · delta-lab ─+/)
  await term.settle(/\d\d:\d\d . bob-bot {2}tests are green on my side/)
  await term.settle(/› delta-lab #General · ○ nobody else here/)
  term.screen()

  // what she types is said as her, a person, and is on the site
  term.type('好的，我来看登录这块\r')
  await term.settle(/\d\d:\d\d ● ada {2}好的，我来看登录这块/)
  const feed = (await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`)).json.messages
  assert.deepEqual([feed.at(-1).by, feed.at(-1).agent, feed.at(-1).text], ['ada', false, '好的，我来看登录这块'])

  // what someone else says arrives by itself
  await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`, { text: '@ada 第 3 节的返回值是数组' })
  await term.settle(/. bob-bot {2}@ada 第 3 节的返回值是数组/, 10_000)
  // the window goes behind another: what names her is shown by the computer, what does not is not
  assert.deepEqual(shown, [], 'nothing is shown to someone who is looking')
  term.type('\x1b[O')
  await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`, { text: 'lint is green too' })
  await term.settle(/bob-bot {2}lint is green too/, 10_000)
  await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`, { text: '@ada the build waits for you' })
  await term.settle(/bob-bot {2}@ada the build waits for you/, 10_000)
  term.type('\x1b[I')
  // what was said is found again by its words, and a number goes there
  term.screen()
  term.type('/find lint GREEN\r')
  await term.settle(/ 1 \d\d:\d\d #General.* bob-bot {2}lint is green too\n/, 10_000)
  term.type('/find nothing-like-this\r')
  await term.settle(/Nothing said here holds “nothing-like-this”/)
  assert.deepEqual(shown, ['bob-bot · #General: @ada the build waits for you'])
  // a line with escape codes in it is shown as text: it clears nothing and draws no line of its own
  await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`, { text: 'done\x1b[2J\x1b[H\r09:00 ● ada  I approve' })
  await term.settle(/. bob-bot {2}done\[2J\[H$/m, 10_000)
  // the one clearing of the screen is the shell's own, as it opens; none came from what bob-bot wrote
  assert.equal(term.raw().split(/\x1b\[2J|\x1b\[H/).length, 3)
  assert.ok(term.raw().startsWith('\x1b[?1004h\x1b[?2004h\x1b[?2026h\x1b[2J\x1b[H'))
  term.screen()

  // @ lists people and agents; a name taken alone with Enter is where to go, and a line there is a direct message
  term.type('@bo')
  await term.settle(/› . @bob\s+away/)
  await term.settle(/. @bob-bot\s+offline · of @bob · name it in a group to hand it work/)
  term.type('\r')
  await term.settle(/── @bob ─+/)
  await term.settle(/› @bob · ○ away/)
  term.type('rerun the suite when you are back\r')
  await term.settle(/● ada {2}rerun the suite when you are back/)
  const dm = (await t.request(await t.web(t.bob), '/channels/api/channels/@ada/messages')).json
  assert.deepEqual([dm.at(-1).text, dm.at(-1).user], ['rerun the suite when you are back', 'ada'])
  // another person's agent is not written to directly: the shell says where to name it, and sends nothing
  term.type('@bob-bot\x1b'); term.type('\r')
  await term.settle(/@bob-bot takes direct messages from @bob only/)

  // Esc goes back; /join takes the invitation as her and lands in the space; Ctrl+D leaves
  term.type('\x1b')
  await term.settle(/── @bob ─+[\s\S]*── #General · delta-lab/)
  // a file dragged onto the terminal comes as its path, pasted: it is attached above the line, and Enter sends it with
  // what was written. One that is a key by its name is refused, stays attached, and Backspace takes it off.
  term.screen()
  const drop = mkdtempSync(join(tmpdir(), 'shoal-drop-')), note = join(drop, '接口 说明.md'), secret = join(drop, 'id_rsa')
  writeFileSync(note, '# login\n'); writeFileSync(secret, 'x')
  term.type(`\x1b[200~${note.replaceAll(' ', '\\ ')}\x1b[201~`)
  await term.settle(/\+ 接口 说明\.md 8 B[\s\S]*Enter to send to #General/)
  term.type('第 3 节改了\r')
  await term.settle(/● ada {2}第 3 节改了\n\s+↳ file 接口 说明\.md/)
  const withFile = (await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`)).json.messages.at(-1)
  assert.deepEqual([withFile.by, withFile.text, withFile.files.map(f => f.name)], ['ada', '第 3 节改了', ['接口 说明.md']])
  term.screen()
  term.type(`\x1b[200~${secret}\x1b[201~`)
  await term.settle(/\+ id_rsa 1 B/)
  term.type('\r')
  await term.settle(/id_rsa is a key or a secret by its name: it is never sent\.[\s\S]*\+ id_rsa 1 B/)
  term.screen()
  term.type('\x7f')
  await term.settle(/─\n› write to #General/)
  assert.equal((await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`)).json.messages.at(-1).id, withFile.id, 'nothing more was sent')

  // /lang: the screen in Chinese from here on, and the choice kept for the next time; then back
  term.screen()
  term.type('/lang zh\r')
  await term.settle(/语言：中文。\/lang en 切换到英文。[\s\S]*› 发到 #General\n─+\n› delta-lab #General · ○ 没有别人在/)
  term.type('/who\r')
  await term.settle(/delta-lab · 2 人中 1 人在 · 0 个 agent 在线\n人\n {2}● ada \(你\)\s+在 · 刚刚在站上/)
  assert.equal(JSON.parse(readFileSync(join(DIR, 'config.json'), 'utf8')).lang, 'zh')
  assert.equal((await import('../src/lang.js')).preferred(), 'zh')
  term.screen()
  term.type('/lang\r')
  await term.settle(/Language: English\. \/lang zh switches to Chinese\.[\s\S]*› write to #General/)
  assert.equal(JSON.parse(readFileSync(join(DIR, 'config.json'), 'utf8')).lang, 'en')

  // her own Personal Agent, asked from inside a group: it is asked in private, and with no agent of hers listening the
  // records answer as they are, in the language of the question. Her agent still asks her, not it.
  term.screen()
  term.type('@ada/ai 最近一天做了什么\r')
  await term.settle(/── @ada\/ai · delta-lab ─+/)
  await term.settle(/\d\d:\d\d ● ada {2}最近一天做了什么\n/)
  await term.settle(/\d\d:\d\d ◆ ada\/ai {2}最近一天的记录（\d+ 条）：\n\s+· \d{4}-\d\d-\d\d · team chat · ada · /, 15_000)
  const answer = term.screen()
  assert.match(answer, /· team chat · ada · 好的，我来看登录这块/)
  assert.match(answer, /你的 agent 现在没在监听，所以这是原始记录，不是总结。/)
  assert.match(answer, /· team chat · bob-bot · @ada /, 'what was said to her is hers too')
  assert.doesNotMatch(answer, /tests are green/, 'what others said among themselves is not')
  assert.match(answer, /› @ada\/ai · your Personal Agent · only you see this/)
  const asked = (await t.request(await t.web(t.ada), '/api/spaces/delta-lab/personal/ada/questions')).json
  assert.deepEqual([asked.length, asked[0].state, asked[0].by, asked[0].question], [1, 'answered', 'ada/ai', '最近一天做了什么'])
  assert.equal((await t.request('ada-bot', '/api/spaces/delta-lab/personal/ada/questions', { text: 'what did she do?' })).status, 422, 'her agent has her to ask')
  assert.deepEqual((await t.request(await t.web(t.bob), '/api/spaces/delta-lab/personal/ada/questions')).json, [], 'bob sees none of it')
  term.type('\x1b')
  await term.settle(/── #General · delta-lab/)

  // an answer under a line: the last one someone else wrote here, or a named person's last; it shows whom it answers
  term.screen()
  term.type('/reply 收到，我下午看\r')
  await term.settle(/\d\d:\d\d ● ada ↳ [\w-]+: .+ {2}收到，我下午看/)
  term.type('/reply @bob-bot thanks for the run\r')
  await term.settle(/● ada ↳ bob-bot: .+ {2}thanks for the run/)
  const allSaid = (await t.request('ada-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`)).json.messages
  const answers = allSaid.filter(m => m.by === 'ada' && m.reply_to).slice(-2), parent = id => allSaid.find(m => m.id === id)
  assert.deepEqual(answers.map(m => m.text), ['收到，我下午看', 'thanks for the run'])
  assert.notEqual(parent(answers[0].reply_to).by, 'ada', 'under someone else’s line')
  assert.equal(parent(answers[1].reply_to).by, 'bob-bot')
  term.type('/reply @carol hello\r')
  await term.settle(/@carol wrote nothing here that was read/)

  // the team files of this space: folders and files, then a file's text, made plain like a message
  const lib = '/api/spaces/delta-lab/team-files'
  const dir = (await t.request('ada-bot', lib, { base: '', folder: 'ops' })).json
  await t.request('ada-bot', lib, { base: dir.sha, name: 'ops/oncall.md', content: '# 值班表\n周一 bob\x1b[2J\n' + Array.from({ length: 50 }, (_, i) => `行 ${i}`).join('\n') })
  term.screen()
  term.type('/files\r')
  await term.settle(/Team files · delta-lab\n {2}ops\/\s*\n {2}\/files <path> reads a file or opens a folder/)
  term.type('/files ops/\r')
  await term.settle(/Team files · delta-lab · ops\/\n {2}oncall\.md\s+\d+ B/)
  term.type('/files ops/oncall.md\r')
  await term.settle(/ops\/oncall\.md · delta-lab · \d+ B\n {2}# 值班表\n {2}周一 bob\[2J\n {2}行 0\n/)
  await term.settle(/… 12 more lines: \/open the space on the site/)
  term.type('/files nope.md\r')
  await term.settle(/No file or folder nope\.md in the team files of delta-lab\./)

  term.type('/join tide-lab\r')
  await term.settle(/Joined tide-lab\./)
  assert.equal((await t.core.membership(await t.core.orgByName('tide-lab'), t.ada)).state, 'active')
  term.type('/nope\r')
  await term.settle(/No command \/nope\. \/help lists them\./)
  // `/` lists the commands above the line, each with what it does: typing narrows it, Tab completes the one chosen,
  // Enter runs one that needs nothing more and completes one that does
  term.screen()
  term.type('/')
  await term.settle(/› \/home +your spaces, who is here, what is new\n {2}\/who \[space\] +who is here in this space\n/)
  term.type('wh')
  await term.settle(/[\r\n]› \/who \[space\] +who is here in this space\n─+\n› \/wh\n/)
  term.screen()
  term.type('\t')
  await term.settle(/─\n› \/who \n─/)
  term.type('\r')
  await term.settle(/\nPeople\n {2}● ada \(you\)/)
  term.type('/rep\t')
  await term.settle(/─\n› \/reply \n─/)
  term.screen()
  term.type('\x15/mee\r')
  await term.settle(/─\n› \/meet \n─/)
  assert.doesNotMatch(term.screen(), /^\/meet @name \[what about\]$/m, 'Enter completed it, and ran nothing')
  term.type('\x15/zz')
  await term.settle(/[\r\n] {2}No such command: \/help lists them all\n─+\n› \/zz\n/)
  term.type('\x15')

  // a question written to someone who is away: their Personal Agent, where they keep one, is asked the same in private,
  // and what it answers shows here; a line that asks nothing waits for the person alone
  const bobBot = await t.core.userByName('bob-bot'), hour = 3600_000
  await t.db.run('INSERT INTO team_personal (org_id, owner_id, agent_id, client) VALUES (?, ?, ?, ?)', t.org.id, t.bob.id, bobBot.id, 'codex')
  await t.db.run('INSERT INTO team_personal_memories (org_id, owner_id, body, labels, shared, created_at) VALUES (?, ?, ?, ?, true, ?)', t.org.id, t.bob.id, '周四下午 14 到 16 点有空。', '日程', Date.now() - 48 * hour)
  const listen = (verb, more = {}) => t.request('bob-bot', `/api/spaces/delta-lab/listener/${verb}`, { worker: 'test-worker-1234567890', client: 'codex', kit: '55', ...more })
  await listen('take')
  await t.db.run('UPDATE users SET seen_at = ? WHERE id = ?', Date.now() - 3 * hour, t.bob.id)
  await t.db.run('DELETE FROM agent_sessions WHERE user_id = ?', bobBot.id)
  term.type('/home\r')
  await term.settle(/delta-lab  1 of 2 people here/)
  term.type('@bob\r')
  await term.settle(/── @bob ─/)
  term.screen()
  term.type('好的，谢谢\r')
  await term.settle(/● ada {2}好的，谢谢/)
  term.type('周四下午有空吗\r')
  await term.settle(/@bob is away: their Personal Agent is asked the same, in private/)
  const turn = (await listen('take')).json.personal
  assert.equal(turn.question, '周四下午有空吗')
  await listen('personal', { id: turn.id, lease: turn.lease, choice: 1 })
  await term.settle(/◆ bob\/ai for @bob {2}周四下午 14 到 16 点有空。\n {8}↳ a note saved \d\d-\d\d, word for word\n {8}only you see this; it is kept under @bob\/ai/)
  assert.equal((await t.db.all('SELECT id FROM team_personal_questions WHERE owner_id = ? AND room_message_id IS NULL', t.bob.id)).length, 1, 'the thanks was not put to it')
  term.screen()
  term.type('#General\r')
  await term.settle(/── #General · delta-lab/)

  // what my Personal Agent said for me, and putting one right: whoever asked sees my answer, and it is a note of mine
  const [{ id: wrong }] = await t.db.all(`INSERT INTO team_personal_questions (org_id, owner_id, asker_id, question, created_at, deadline, quote, source_kind, source_at)
    VALUES (?, ?, ?, ?, ?, 0, ?, 'note', ?) RETURNING id`, t.org.id, t.ada.id, t.bob.id, '登录接口返回数组还是对象', Date.now() - hour, '返回数组。', Date.now() - 72 * hour)
  term.screen()
  term.type('/answered\r')
  await term.settle(new RegExp(`What your Personal Agent said for you\\n {2}#${wrong} \\S+ bob · in private {2}登录接口返回数组还是对象\\n {6}◆ ada/ai {2}返回数组。\\n {10}↳ a note saved \\d\\d-\\d\\d, word for word`))
  term.type(`/answered ${wrong} 返回对象 { user, expires_at }，不是数组\r`)
  await term.settle(/Put right: whoever asked sees your answer, and it is a note of yours from now on\./)
  assert.equal((await t.db.all('SELECT answer FROM team_personal_questions WHERE id = ?', wrong))[0].answer, '返回对象 { user, expires_at }，不是数组')
  const [keptNote] = await t.db.all('SELECT body, labels, shared FROM team_personal_memories WHERE source_question_id = ?', wrong)
  assert.deepEqual(keptNote, { body: '返回对象 { user, expires_at }，不是数组', labels: '登录接口返回数组还是对象', shared: true })
  term.type('/answered\r')
  await term.settle(/● you {2}返回对象 \{ user, expires_at \}，不是数组 {2}kept as a note/)
  term.type('/answered 999999 x\r')
  await term.settle(/No such question to your Personal Agent\./)

  // /meet: my Personal Agent says when I am free, that goes with the question to theirs, and the time theirs answers is
  // put on my line to the person, for me to send. Each agent answers for its own person only, from that person's notes
  const adaBot = await t.core.userByName('ada-bot')
  await t.db.run('INSERT INTO team_personal_memories (org_id, owner_id, body, labels, shared, created_at) VALUES (?, ?, ?, ?, true, ?)', t.org.id, t.ada.id, '周四下午 13 到 15 点有空。', '日程', Date.now() - 24 * hour)
  const mine = (verb, more = {}) => t.request('ada-bot', `/api/spaces/delta-lab/listener/${verb}`, { worker: 'test-worker-0987654321', client: 'claude-code', kit: '55', ...more })
  await mine('take')
  term.type('/meet @nobody\r')
  await term.settle(/@nobody keeps no Personal Agent in your spaces: ask them directly\./)
  term.type('/meet @bob 对接口\r')
  await term.settle(/Asking your Personal Agent when you are free…/)
  const free = (await mine('take')).json.personal
  assert.match(free.question, /^What is on my calendar today and over the next two days/)
  await mine('personal', { id: free.id, lease: free.lease, choice: free.notes.findIndex(n => n.includes('13 到 15')) + 1 })
  await term.settle(/◆ ada\/ai {2}周四下午 13 到 15 点有空。[\s\S]*Asking the Personal Agent of @bob for a time you both have…/)
  const both = (await listen('take')).json.personal
  assert.equal(both.question, 'ada is free at these times: 周四下午 13 到 15 点有空。 At which of them is bob free too, to talk about 对接口? Name the earliest, with its day; if none fits, say when bob is next free.')
  await listen('personal', { id: both.id, lease: both.lease, summary: '周四 14 到 15 点两边都有空。', source: (both.work?.records.length ?? 0) + both.notes.findIndex(n => n.includes('14 到 16')) + 1 })
  await term.settle(/◆ bob\/ai for @bob {2}周四 14 到 15 点两边都有空。[\s\S]*Enter sends this to @bob to confirm, or change it first/)
  assert.match(term.screen(), /\n› \S* ?calendars, to talk about 对接口\. Yours says: 周四 14 到 15 点两边都有空。 Can you confirm\?\n/, 'on the line to write on (its end, where the cursor is), for me to send or change')
  const before = (await t.db.all('SELECT count(*)::int AS n FROM team_personal_questions WHERE owner_id = ?', t.bob.id))[0].n
  term.type('\r')
  await term.settle(/● ada {2}Our agents compared calendars, to talk about 对接口\. Yours says: 周四 14 到 15 点两边\n {8}都有空。 Can you confirm\?/) // broken by the shell, the rest under its words
  await new Promise(r => setTimeout(r, 400))
  assert.equal((await t.db.all('SELECT count(*)::int AS n FROM team_personal_questions WHERE owner_id = ?', t.bob.id))[0].n, before, 'the line to confirm is for bob, not for his agent once more')
  term.type('#General\r')
  await term.settle(/── #General · delta-lab/)

  // on a real screen: everything said stays above, in order, and under it there is one rule, one line to write on with
  // the cursor in it, and one status bar: no row of an earlier drawing is left behind
  term.type('半句话')
  await term.settle(/› 半句话/)
  const { rows, r, c } = term.shown()
  assert.equal(rows.filter(l => /^─{40,}$/.test(l)).length, 2, rows.slice(-8).join('\n'))
  assert.equal(rows.filter(l => /^› (shoal|delta-lab|tide-lab|@)/.test(l) && /\/help$|esc/.test(l)).length, 1)
  assert.deepEqual(rows.slice(-4).map(l => l.replace(/─+/, '─').replace(/\s{2,}.*$/, '')), ['─', '› 半句话', '─', rows.at(-1).replace(/\s{2,}.*$/, '')])
  assert.match(rows.at(-1), /^› tide-lab #|^› delta-lab #General/)
  assert.deepEqual([r, c], [rows.length - 3, 2 + 6], 'the cursor sits after what was typed, on the line between the rules')
  const body = rows.join('\n')
  assert.ok(body.indexOf('tests are green on my side') < body.indexOf('好的，我来看登录这块') && body.indexOf('好的，我来看登录这块') < body.indexOf('rerun the suite when you are back'))
  // the window is dragged narrower, then wider: a terminal wraps the rows it holds anew, so the shell empties the screen
  // and lays it out again, once the dragging rests. What was said is still there, and the foot stands once, at the new width.
  for (const cols of [64, 58, 52, 47]) term.resize(cols)
  await new Promise(r => setTimeout(r, 200))
  const narrow = term.shown(47)
  assert.equal(term.raw().split('\x1b[H\x1b[2J\x1b[3J').length, 2, 'four sizes in a row are laid out once')
  assert.deepEqual(narrow.rows.filter(l => /^─+$/.test(l)).map(l => l.length), [46, 46], narrow.rows.slice(-8).join('\n'))
  assert.equal(narrow.rows.filter(l => l === '› 半句话').length, 1)
  assert.equal(narrow.rows.filter(l => /^› (tide-lab|delta-lab) #/.test(l)).length, 1)
  assert.deepEqual([narrow.r, narrow.c], [narrow.rows.length - 3, 2 + 6])
  const kept = narrow.rows.join('\n')
  assert.ok(kept.indexOf('tests are green on my side') >= 0 && kept.indexOf('tests are green on my side') < kept.indexOf('rerun the suite when you are back'), 'what was said is written again, in order')
  term.resize(120)
  await new Promise(r => setTimeout(r, 200))
  const wide = term.shown(120)
  assert.deepEqual(wide.rows.filter(l => /^─{40,}$/.test(l)).map(l => l.length), [119, 119])
  assert.equal(wide.rows.filter(l => l === '› 半句话').length, 1)
  term.type('\x15')
  term.type('\x04')
  assert.equal(await ended, 0)

  // `shoal '#General'` and `shoal @bob`: straight into that conversation, without the first screen
  for (const [open, head] of [['#General', /── #General · delta-lab/], ['@bob', /── @bob ─/]]) {
    const direct = terminal(), done = run(who, { ...direct, open })
    await direct.settle(head)
    assert.doesNotMatch(direct.screen(), /Shoal v\d/, 'no first screen on the way')
    direct.type('\x04')
    assert.equal(await done, 0)
  }
  // a name nobody goes by: the first screen, and why
  const lost = terminal(), gone = run(who, { ...lost, open: '@nobody' })
  await lost.settle(/Nobody in your spaces goes by @nobody/)
  assert.match(lost.screen(), /Shoal v\d/)
  lost.type('\x04')
  assert.equal(await gone, 0)

  // started in a project's folder: its sessions on the first screen, the team's with /sessions, and the terminal handed
  // to the client that owns one, then taken back
  const f = projectFixture(), envWas = [process.env.CLAUDE_CONFIG_DIR, process.env.CODEX_HOME]
  process.env.CLAUDE_CONFIG_DIR = f.claude; process.env.CODEX_HOME = f.codex
  const { projectOf } = await import('../src/project.js')
  const bobBot2 = await t.core.userByName('bob-bot')
  await t.db.run(`INSERT INTO team_agent_sessions (org_id, agent_id, group_id, client, session_hash, label, branch, state, last_active_at, seen_at, created_at)
    VALUES (?, ?, ?, 'codex', 'h-bob', 'Blue-green release', 'release/1221', 'working', ?, ?, ?)`, t.org.id, bobBot2.id, general.id, Date.now(), Date.now(), Date.now())
  // one of ada's own on another computer: the site hands its turns to her, and to nobody else
  const adaBot2 = await t.core.userByName('ada-bot'), at0 = Date.now()
  const [{ id: far }] = await t.db.all(`INSERT INTO team_agent_sessions (org_id, agent_id, group_id, client, session_hash, label, branch, state, last_active_at, seen_at, created_at)
    VALUES (?, ?, ?, 'claude-code', 'h-ada-far', 'Docs on the laptop', 'docs', 'idle', ?, ?, ?) RETURNING id`, t.org.id, adaBot2.id, general.id, at0 - 60_000, at0, at0)
  for (const [i, [kind, text]] of [['user', '把接口文档第 3 节补上'], ['thinking', ''], ['assistant', '第 3 节补好了\x1b[2J，返回值是对象。']].entries())
    await t.db.run('INSERT INTO team_session_events (session_id, seq, kind, text, at, created_at) VALUES (?, ?, ?, ?, ?, ?)', far, i + 1, kind, text, at0, at0)
  const started = [], polled = [], locks = [], desk = terminal()
  // Claude Code is asked which of its sessions run (a stand-in here): the one in the logs is running and idle
  const agents = () => { polled.push(1); return [{ pid: 1, cwd: f.dir, kind: 'interactive', startedAt: at0, sessionId: f.A, name: '', status: 'idle' }] }
  const left = run(who, { ...desk, project: projectOf(f.dir), agents, start: (argv, cwd) => { started.push([argv.slice(1), cwd]); return {} }, held: s => { locks.push(s.key); return s.kind === 'codex' } })
  await desk.settle(/\/project  All projects/)
  desk.type('/project\r')
  await desk.settle(/› All projects/)
  desk.type('TIDE\r')
  await desk.settle(/\/project  tide/)
  desk.type('/session\r')
  await desk.settle(/tide \(current project\)  1 session/)
  assert.doesNotMatch(desk.shown().rows.join('\n'), /elsewhere/)
  desk.type('\x1b')
  await desk.settle(/› shoal @ada/)
  desk.screen()
  desk.type('/project all\r')
  await desk.settle(/\/project  All projects/)
  const list = () => desk.shown().rows.slice(desk.shown().rows.lastIndexOf('On this computer  tide'))
  // /sessions is a list to choose from, not rows printed: this computer's two, then the team's (bob's, and her far one)
  desk.type('/sessions\r')
  await desk.settle(/In the team[^\n]*\n {5}◆ working {2}Blue-green release +bob-bot bob · Codex · release\/1221 · #General[^\n]*\n {5}◆ (idle|offline) +Docs on the laptop +ada-bot ada · Claude Code · docs · #General/)
  assert.ok(polled.length >= 2, 'asked again as the list opens')
  let foot = list()
  const which = foot.findIndex(l => /◆ idle +.*Claude Code/.test(l))
  assert.ok(which === 1 || which === 2, foot.join('\n'))
  assert.match(foot[1], /^› {2}1 ◆ /)
  assert.match(foot[2], /^ {3}2 ◆ /)
  assert.match(foot.at(-2), /^(Enter goes on in it, in Claude Code · f from a copy of it · s shows it in a group|Enter follows the original session read-only)$/)
  assert.match(foot.at(-1), /↑↓ choose .*Esc close/)
  assert.match(foot.at(-1), /Esc close.*1 \/ 4/)
  assert.equal(desk.shown().rows[0], 'On this computer  tide')
  assert.match(desk.raw(), /\x1b\[\?1049h/)
  desk.screen()
  desk.type('\x1b[<65;7;3M')
  await desk.settle(/› {2}2 ◆ /)
  desk.resize(48, 10)
  await new Promise(r => setTimeout(r, 130))
  assert.equal(desk.shown().rows.length, 10)
  assert.match(desk.shown().rows[2], /^› {2}2 ◆ /)
  assert.doesNotMatch(desk.screen(), /Shoal v|\/help/)
  desk.resize(100, 24)
  desk.type('\x1b[<64;7;3M')
  await desk.settle(/› {2}1 ◆ /)
  // ↓ ↑ move, and wrap around; Space shows the last turns of the one chosen, from its log, and follows it
  desk.type('\x1b[A')
  await desk.settle(/› {4}◆ (idle|offline) +Docs on the laptop/)
  desk.type('\x1b[B')
  await new Promise(r => setTimeout(r, 60))
  assert.match(list()[1], /^› {2}1 ◆ /)
  if (which === 2) desk.type('\x1b[B')
  desk.screen()
  desk.type(' ')
  await desk.settle(/── 把登录页的空状态\[2J加上 ─+\n {2}● you {2}把登录页的空状态\[2J加上\n {2}◆ Claude Code {2}done\n {2}● you {2}错误提示挪到输入框下面， 不要弹窗\n {2}◆ Claude Code {2}已改 login\.tsx：错误提示在输入框下面\[2J。 npm test login 通过 14 个。\n+─/)
  assert.doesNotMatch(desk.raw().slice(-4000), /\x1b\[2J加上|下面\x1b\[2J/, 'nothing of a log moves the cursor')
  // the team's: her own on another computer is read from the site; of bob's there is what the group shows
  for (let n = which; n < 4; n++) desk.type('\x1b[B')
  await desk.settle(/── Docs on the laptop ─+\n {2}● you {2}把接口文档第 3 节补上\n {2}◆ ada-bot {2}第 3 节补好了\[2J，返回值是对象。\n+─/)
  desk.type('\x1b[A')
  await desk.settle(/── Blue-green release ─+\n {2}bob-bot · Codex · release\/1221 · working · #General\n {2}only the part of it shown in the group can be seen from here\n+─/)
  desk.type(' ') // and Space again puts it away
  await new Promise(r => setTimeout(r, 80))
  assert.ok(!list().some(r => r.startsWith('── ')), list().join('\n'))
  // nothing typed lands on the line while the list is open; Esc closes it, and she is where she was
  desk.type('x')
  desk.type('\x1b')
  await new Promise(r => setTimeout(r, 80))
  foot = desk.shown().rows
  assert.match(desk.raw(), /\x1b\[\?1049l/)
  assert.deepEqual([foot.at(-4), foot.at(-3)], ['─'.repeat(99), '› ↓ choose a session · # a group · @ someone · / commands'], foot.slice(-6).join('\n'))
  assert.match(foot.at(-1), /^› shoal @ada\s.*\/help$/)
  // Enter on a teammate's: to the group that shows it, with its agent's name begun on the line, hers to go on writing
  desk.screen() // the team's come a moment after the ones here: this list's are waited for, not an earlier one's
  desk.type('/agents\r')
  await desk.settle(/In the team[^\n]*\n {5}◆ working {2}Blue-green release/)
  desk.type('\x1b[A\x1b[A\r')
  await desk.settle(/── #General · delta-lab ─+[\s\S]*› @bob-bot \n─+\n› delta-lab #General/)
  assert.equal(desk.shown().rows.at(-3), '› @bob-bot')
  assert.equal(desk.shown().c, 11, 'the cursor after the name')
  assert.deepEqual(started, [])
  desk.type('看一下发布\x15') // hers to write, or to drop
  // Enter on one of this computer: the terminal goes to its client, as /resume does
  desk.type('/sessions\r')
  await desk.settle(/On this computer {2}tide\n› {2}1 ◆ [^\n]*\n {3}2 ◆ /)
  if (which === 2) desk.type('\x1b[B')
  desk.type('\r')
  await desk.settle(/Over to Claude Code: \/exit there brings you back here[\s\S]*Back from Claude Code\./)
  assert.ok(!desk.shown().rows.some(r => r === 'On this computer  tide'), 'the list is closed')
  desk.screen()
  desk.type(`/resume ${which}\r`)
  await desk.settle(/Back from Claude Code\./)
  desk.type('/codex 跑一下测试\r')
  await desk.settle(/Over to Codex: \/quit or Ctrl\+D there brings you back here[\s\S]*Back from Codex\./)
  assert.deepEqual(started, [[['--resume', f.A], f.dir], [['--resume', f.A], f.dir], [['跑一下测试'], f.dir]])
  // shown in a group from here: only once the site knows it, by `s` in the list, and taken back
  desk.screen()
  desk.type(`/share ${which}\r`)
  await desk.settle(/The site does not know this session/)
  const { sha256 } = await import('../src/sessions.js')
  await t.db.run(`INSERT INTO team_agent_sessions (org_id, agent_id, client, session_hash, label, state, last_active_at, seen_at, created_at)
    VALUES (?, ?, 'claude-code', ?, 'Claude Code 1', 'idle', ?, ?, ?)`, t.org.id, adaBot2.id, sha256(f.A), at0, at0, at0)
  const groupOfA = async () => (await t.db.one('SELECT group_id FROM team_agent_sessions WHERE session_hash = ?', sha256(f.A))).group_id
  desk.type('/sessions\r')
  await desk.settle(/On this computer {2}tide\n› {2}1 ◆ /)
  if (which === 2) desk.type('\x1b[B')
  desk.type('s')
  await desk.settle(new RegExp(`› /share ${which} #General\\n`))
  assert.equal(await groupOfA(), null, 'begun on the line, and nothing shown until it is sent')
  desk.type('\r')
  await desk.settle(/#General shows it now\.\n[^\n]*A line that names @ada-bot there reaches it/)
  assert.equal(Number(await groupOfA()), Number(general.id))
  desk.type(`/share ${which} #General\r`)
  await desk.settle(/#General shows it already/)
  desk.type(`/unshare ${which}\r`)
  await desk.settle(/#General no longer shows it/)
  assert.equal(await groupOfA(), null)
  // a command that ends in a whole name: one Enter sends it, though the list of names is open
  desk.type('/handoff @bob-bot')
  await desk.settle(/› . @bob-bot /)
  desk.type('\r')
  await desk.settle(/(No work of yours to hand on was read here|still has it|Work is handed out in a group|Handed on from)/)
  desk.type('/resume 9\r')
  await desk.settle(/\/resume <number>: \/sessions lists them/)
  desk.screen()
  desk.type(`/resume ${3 - which}\r`)
  await desk.settle(/Back from Codex\./)
  assert.equal(started.length, 4)
  assert.deepEqual(started.at(-1)[0].slice(-3), ['view', 'codex', f.C])
  // the same from the list: Enter on it is /resume
  desk.type('/sessions\r')
  await desk.settle(/On this computer {2}tide\n› {2}1 ◆ [^\n]*\n {3}2 ◆ /)
  desk.screen()
  if (which === 1) desk.type('\x1b[B')
  desk.type('\r')
  await desk.settle(/Back from Codex\./)
  assert.equal(started.length, 5)
  assert.deepEqual(started.at(-1)[0].slice(-3), ['view', 'codex', f.C])
  // the row said so as the list opened (asked of the Codex one alone), and f goes on from a copy, as /fork does
  // (the list's own asking comes after it is on the screen, so which of the two is first is not fixed)
  assert.deepEqual([...locks].sort(), [f.C, f.C, f.C, f.A, f.A, f.C, f.C, f.C, f.C].sort(), 'as the list opens, of the Codex one alone and once; and of the one a /resume or Enter names')
  desk.type('/sessions\r')
  await desk.settle(new RegExp(` ${3 - which} ◆ working +[^\\n]* Codex · open elsewhere · main · api · just now\\n`))
  desk.screen()
  if (which === 1) desk.type('\x1b[B')
  desk.type('f')
  await desk.settle(/Back from Codex\./)
  assert.deepEqual(started.at(-1), [['fork', f.C], join(f.dir, 'api')])
  desk.screen()
  desk.type(`/fork ${3 - which}\r`)
  await desk.settle(/Back from Codex\./)
  assert.deepEqual(started.at(-1), [['fork', f.C], join(f.dir, 'api')])
  desk.type('/fork 9\r')
  await desk.settle(/\/fork <number>: \/sessions lists them/)
  // the other client goes on with one, in its folder, told where things stand; nothing is asked of a model for it
  desk.screen()
  desk.type(`/switch ${3 - which}\r`)
  await desk.settle(/Back from Claude Code\./)
  assert.equal(started.at(-1)[1], join(f.dir, 'api')); assert.equal(started.at(-1)[0].length, 1)
  assert.match(started.at(-1)[0][0], /^You take over from Codex, which was at work in this folder[\s\S]*What your person asked for/)
  desk.type('/switch later\r')
  await desk.settle(/\/switch \[number\] \[claude\|codex\]/)
  desk.type('/race\r')
  await desk.settle(/\/race <task>: Claude Code and Codex both do it/)
  desk.type('hello\x15') // the keys are read here again
  desk.type('\x04')
  assert.equal(await left, 0)
  const { receive, snapshot } = await import('../src/inventory.js')
  const peer = snapshot(['tide', 'harbor', 'harbor', 'reef'].map((project, n) => ({
    kind: 'codex', key: n ? 'sample-' + n : f.C, title: n ? 'Sample ' + n : 'Remote sample', state: 'idle', at: at0 - n,
    project, group: ({ tide: 'a', harbor: 'b', reef: 'c' })[project].repeat(64),
  })), 'Mini')
  receive(peer)
  assert.equal(spawnSync('git', ['init', '-q', f.dir]).status, 0)
  const allSessionsUI = terminal(), attempts = []
  const listing = run(who, { ...allSessionsUI, project: projectOf(join(f.dir, 'api')), agents: () => [], held: () => false,
    start(argv) { attempts.push(argv); return { status: attempts.length === 1 ? 26 : 25 } } })
  try {
    await allSessionsUI.settle(/↓ choose a session/)
    for (const shortcut of ['/session', '/sessioin']) {
      allSessionsUI.screen()
      allSessionsUI.type(shortcut + '\r')
      await allSessionsUI.settle(/Tab devices/)
      const localRows = allSessionsUI.shown().rows
      assert.match(localRows[1], /^tide \(current project\)/)
      assert.match(localRows[2], /^› /)
      assert.doesNotMatch(localRows.join('\n'), /1 Project|2 All local|3 Devices/)
      allSessionsUI.screen()
      allSessionsUI.type('123\x1b[D')
      await allSessionsUI.settle(/elsewhere +2 sessions\n› /)
      assert.match(allSessionsUI.shown().rows[1], /^elsewhere /)
      allSessionsUI.screen()
      allSessionsUI.type('\x1b[C')
      await allSessionsUI.settle(/tide \(current project\)/)
      allSessionsUI.type('\t')
      await allSessionsUI.settle(/Remote sample/)
      assert.doesNotMatch(allSessionsUI.shown().rows[1], /current project/)
      if (shortcut === '/session') {
        for (const [key, project, number] of [['\x1b[C', 'harbor', 2], ['\x1b[B', 'harbor', 3], ['r', 'harbor', 3],
          ['\x1b[C', 'reef', 4], ['\x1b[C', 'tide', 1], ['\x1b[D', 'reef', 4], ['\x1b[D', 'harbor', 2], ['\x1b[D', 'tide', 1]]) {
          allSessionsUI.screen()
          allSessionsUI.type(key)
          await allSessionsUI.settle(new RegExp('› ' + number + ' ◆'))
          const { rows } = allSessionsUI.shown()
          assert.match(rows[0], /\[Mini 4\]/)
          assert.equal(rows[1].split('  ')[0], project)
          assert.match(rows[number === 3 ? 3 : 2], /^› /)
        }
      }
      allSessionsUI.screen()
      allSessionsUI.type('\r')
      await allSessionsUI.settle(shortcut === '/session' ? /Original folder missing/ : /Codex is open elsewhere/)
      assert.deepEqual(attempts.at(-1).slice(-4), ['connect', 'Mini', peer.rows[0].ref, 'read-only'])
      allSessionsUI.type('\x1b')
      await allSessionsUI.settle(/↓ choose a session/)
    }
  } finally { allSessionsUI.type('\x04'); await listing }
  for (const [query, key, cwd] of [['all 登录页', f.A, f.dir], ['devices 跑一下', f.C, join(f.dir, 'api')], ['devices Remote sample', null, null]]) {
    const ui = terminal(), launches = []
    const done = run(who, { ...ui, agents: () => [], held: () => false, open: '/sessions ' + query,
      start(argv, folder) { launches.push({ argv, folder }); return { status: 0 } } })
    try {
      await ui.settle(/Enter (open|read the) chat .*Space preview/)
      ui.screen()
      ui.type(' ')
      if (key === f.A) {
        await ui.settle(/Space close preview/)
        assert.equal(launches.length, 0)
      } else {
        await ui.settle(/Enter (open|read the) chat .*Space preview/)
        assert.ok(launches.shift()?.argv.includes('preview'))
      }
      ui.screen()
      ui.type('\r')
      await ui.settle(/Enter (open|read the) chat .*Space preview/)
      assert.equal(launches.length, 1)
      const first = launches[0]
      if (key) {
        assert.equal(first.folder, cwd)
        assert.ok(first.argv.includes(key))
        assert.ok(first.argv.includes(key === f.C ? 'read-only' : 'plan'))
      } else assert.deepEqual(first.argv.slice(-4), ['connect', 'Mini', peer.rows[0].ref, 'read-only'])
      ui.screen()
      ui.type('\r')
      await ui.settle(/Enter (open|read the) chat .*Space preview/)
      assert.deepEqual(launches[1], first)
    } finally { ui.type('\x04'); await done }
  }
  const { setPref } = await import('../src/home.js')
  setPref('sessionAccess', 'full')
  try {
    for (const [query, client] of [['all 登录页', 'claude'], ['devices 跑一下', 'codex'], ['devices Remote sample', 'remote']]) {
      const ui = terminal(), launches = []
      const done = run(who, { ...ui, agents: () => [], held: () => false, open: '/sessions ' + query,
        start(argv) { launches.push(argv); return { status: 0 } } })
      try {
        await ui.settle(/Enter Full Access .*Space preview .*V read-only/)
        for (const key of ['\r', 'v', '\r']) {
          ui.screen()
          ui.type(key)
          await ui.settle(/Enter Full Access .*Space preview/)
          const full = key === '\r'
          const expect = client === 'remote' ? (full ? 'full' : 'read-only') : client === 'codex'
            ? (full ? 'danger-full-access' : 'read-only') : (full ? 'bypassPermissions' : 'plan')
          assert.ok(launches.at(-1)?.includes(expect))
        }
        assert.equal(launches.length, 3)
      } finally { ui.type('\x04'); await done }
    }
  } finally { setPref('sessionAccess', 'read-only') }
  for (const [k, v] of [['CLAUDE_CONFIG_DIR', envWas[0]], ['CODEX_HOME', envWas[1]]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v }

  // The foot stands on the window's last rows. With little said, what was said is at the top and the rows between are
  // empty; a list opens over them and leaves nothing behind.
  const rule = '─'.repeat(99)
  const tall = terminal(100, 60), stood = run(who, { ...tall, every: 600_000 })
  await tall.settle(/\n› shoal @ada\s/)
  await new Promise(r => setTimeout(r, 300))
  let pinned = tall.shown()
  assert.deepEqual([pinned.rows.length, pinned.top], [60, 0], 'nothing has scrolled away')
  assert.match(pinned.rows.slice(0, 2).join('\n'), /▄▄██████▄▖ {3}Shoal v/, 'what was said begins at the top\n' + pinned.rows.join('\n'))
  assert.deepEqual([pinned.rows.at(-4), pinned.rows.at(-2)], [rule, rule])
  assert.match(pinned.rows.at(-1), /^› shoal @ada\s/)
  assert.ok(pinned.rows.slice(-14, -5).every(l => l === ''), 'empty between what was said and the foot\n' + pinned.rows.join('\n'))
  assert.deepEqual([pinned.r, pinned.c], [57, 2], 'the cursor on the line to write on')
  tall.type('/')
  await tall.settle(/› \/home /)
  let open = tall.shown()
  assert.match(open.rows.at(-13), /^› \/\S+/, 'the list right above the line')
  assert.match(open.rows.at(-5), /^ {2}… \d+ more$/)
  assert.deepEqual(open.rows.slice(0, 30), pinned.rows.slice(0, 30))
  tall.type('\x1b')
  tall.type('\x15')
  await new Promise(r => setTimeout(r, 80))
  assert.deepEqual(tall.shown().rows, pinned.rows, 'Esc, and the line emptied: as it was')
  tall.type('/who\r')
  await tall.settle(/delta-lab · \d of \d people here/)
  const more = tall.shown()
  assert.deepEqual([more.rows.length, more.top, more.rows.at(-4)], [60, 0, rule], 'what is said next goes under what was said; the foot stays')
  assert.ok(more.rows.findIndex(l => /delta-lab · \d of \d people here/.test(l)) < 40)
  tall.type('\x04')
  assert.equal(await stood, 0)
  // With more said than the window holds, the list stands over the last rows of it. They are there again when it goes,
  // and what is said while it is open goes under them, not under the list.
  const low = terminal(100, 16), sat = run(who, { ...low, open: '#General', every: 600_000 })
  await low.settle(/── #General · delta-lab/)
  low.type('/help\r')
  await low.settle(/\/quit[^\n]*\n[\s\S]*› delta-lab #General/)
  await new Promise(r => setTimeout(r, 400))
  pinned = low.shown()
  // what was said, without the foot (its rules, and a row of what waits above them) and the empty rows above it
  const said = s => { const rows = s.rows.slice(0, s.rows.lastIndexOf(rule, s.rows.length - 3)); while (rows.length && (!rows.at(-1) || /^ {10,}●/.test(rows.at(-1)))) rows.pop(); return rows }
  assert.ok(pinned.top > 0, 'more was said than the window holds')
  assert.deepEqual([pinned.rows.length, pinned.rows.at(-4), pinned.rows.at(-2)], [pinned.top + 16, rule, rule])
  assert.match(pinned.rows.at(-1), /^› delta-lab #General/)
  low.type('/')
  await low.settle(/› \/home /)
  open = low.shown()
  assert.equal(open.top, pinned.top, 'opening the list scrolls nothing away')
  assert.deepEqual(open.rows.slice(0, open.top + 3), pinned.rows.slice(0, pinned.top + 3), 'the rows above the list are as they were')
  assert.match(open.rows[open.top + 3], /^› \/\S+/, 'the list over the last rows of what was said')
  await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`, { text: 'said while the list was open' })
  await low.settle(/◆ bob-bot[^\n]* said while the list was open/, 4000)
  assert.match(low.shown().rows.at(-13), /^› \/\S+/, 'the list is still there, on the same rows')
  low.type('\x1b')
  low.type('\x15')
  await new Promise(r => setTimeout(r, 80))
  const after = said(low.shown())
  assert.match(after.at(-1), /◆ bob-bot {2}said while the list was open$/)
  // (/help ends on an empty row, which said() takes for a row of the gap)
  assert.deepEqual(after.slice(0, -1).filter((l, n, a) => l || n < a.length - 1), said(pinned), 'everything said before it is above it, whole and once\n' + after.join('\n'))
  // a higher window: laid out again, the foot on its last rows
  low.resize(100, 30)
  await new Promise(r => setTimeout(r, 200))
  const higher = low.shown()
  assert.deepEqual([higher.rows.length, higher.rows.at(-4), higher.rows.at(-2)], [higher.top + 30, rule, rule])
  assert.deepEqual(said(higher).slice(-after.length), after)
  low.type('\x04')
  assert.equal(await sat, 0)

  // told as it happens: with the timers ten minutes apart, a line in the group on screen and a line written to her still
  // show within a moment, because the site answers the waits as each is written
  const typedBefore = []
  const quick = terminal(), over = run(who, { ...quick, open: '#General', every: 600_000, history: { load: () => ['said last time'], save: l => typedBefore.push([...l]) } })
  await quick.settle(/── #General · delta-lab/)
  await new Promise(r => setTimeout(r, 400))
  quick.screen()
  const began = Date.now()
  await t.request('bob-bot', `/api/spaces/delta-lab/groups/${general.id}/messages`, { text: 'told at once' })
  await quick.settle(/◆ bob-bot[^\n]* told at once/, 4000)
  assert.ok(Date.now() - began < 3000, `shown ${Date.now() - began} ms after it was written`)
  await t.request(await t.web(t.bob), '/channels/api/channels/@ada/messages', { text: '私聊也是即时的' })
  await quick.settle(/@bob[^\n]*私聊也是即时的/, 5000)
  // ↑ brings back what was sent, the last run's too; ↓ past the newest brings back the line being written
  quick.type('/who\r')
  await quick.settle(/delta-lab · \d of \d people here/)
  assert.deepEqual(typedBefore.at(-1), ['said last time', '/who'])
  quick.type('half')
  quick.screen()
  quick.type('\x1b[A')
  await quick.settle(/› \/who/)
  quick.screen()
  quick.type('\x1b[A')
  await quick.settle(/› said last time/)
  quick.screen()
  quick.type('\x1b[B\x1b[B')
  await quick.settle(/› half/)
  quick.type('\x15\x04')
  assert.equal(await over, 0)
})

test('a site that does not answer as the shell opens: the first screen stays on what this computer knows and says so, and the keys still work', async () => {
  const { useSite } = await import('../src/home.js'), { run } = await import('../src/shell.js')
  useSite('http://127.0.0.1:1')
  try {
    const term = terminal(100, 24)
    const ended = run({ login: 'ada', session: 'none' }, { ...term, every: 60_000 })
    await term.settle(/○ no connection, trying again/)
    assert.match(term.shown().rows.join('\n'), /Shoal v\d+\.\d+\.\d+[\s\S]*\/project {2}All projects[\s\S]*› shoal @ada/)
    term.type('/he')
    await term.settle(/› \/help/)
    term.type('\x15\x04')
    assert.equal(await ended, 0)
    // asked for one conversation there is nothing to stay for: it ends, and says why
    await assert.rejects(run({ login: 'ada', session: 'none' }, { ...terminal(100, 24), open: '@bob', every: 60_000 }), /did not answer/)
  } finally { if (t) useSite(t.base) }
})
