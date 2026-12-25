import { test } from 'node:test'
import assert from 'node:assert/strict'
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { projectSessions } from '../src/project.js'
import * as shell from '../src/shell.js'
import { computer, inventory, observeInventory, snapshot, receive, peers } from '../src/inventory.js'

test('all projects include old logs, missing directories, non-Git projects and both clients, without changing the current folder view', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-devices-')))
  const env = { ...process.env }
  t.after(() => { process.env = env; rmSync(root, { recursive: true, force: true }) })
  process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = root
  const codex = join(root, 'sessions/2026/10/01'), claude = join(root, 'projects/test')
  for (const d of [codex, claude]) mkdirSync(d, { recursive: true })
  for (let i = 0; i < 33; i++) {
    const log = join(codex, 'rollout-' + i + '.jsonl')
    writeFileSync(log, JSON.stringify({ type: 'session_meta', payload: { cwd: join(root, 'previous') } }) + '\n' + JSON.stringify({ payload: { type: 'user_message', message: 'Task ' + i } }))
    utimesSync(log, 1, 1)
  }
  writeFileSync(join(claude, 'private-session-key.jsonl'), JSON.stringify({ type: 'user', cwd: claude, message: { content: 'Plan' } }))
  assert.equal(projectSessions({ dir: claude, repo: null }, Date.now(), []).length, 1)
  const rows = inventory([])
  assert.equal(rows.length, 34)
  assert.equal(new Set(rows.map(x => x.project)).size, 2)
  const remote = snapshot(rows, 'Mini')
  const raw = JSON.stringify(remote)
  assert.ok(!raw.includes(root) && !raw.includes('private-session-key') && !raw.includes('.jsonl'))
  const storage = join(root, 'index')
  receive(remote, storage)
  assert.equal(peers(storage)[0].rows.length, 34)
  assert.throws(() => receive({ ...remote, rows: [{ cwd: '/tmp' }] }, storage))
  const p = shell.inventoryPicker('devices', rows, peers(storage), '', 'Mac')
  assert.equal(p.items.length, 68)
  assert.equal(p.items[shell.nextGroup(p)].device, 'Mini')
  assert.equal(shell.inventoryPicker('all', rows, [remote], '', 'Mac').items.length, 34)
  const filtered = shell.inventoryPicker('devices', rows, [remote], 'mini codex previous', 'Mac')
  assert.equal(filtered.items.length, 33)
  assert.ok(filtered.items.every(i => !i.local && !i.team && !i.row.log))
  const lines = shell.footer({ ...shell.newState('ada'), picker: filtered, rows: 20 }, 80).lines.join('\n')
  assert.match(lines, /Mini/)
  assert.match(lines, /previous/)
  assert.doesNotMatch(lines, /resume|fork|share/)
})

test('missing worktrees show a preview and a recovery hint on both devices without sharing paths', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-missing-')))
  const env = { ...process.env }, { useLang } = await import('../src/lang.js')
  t.after(() => { useLang('en'); process.env = env; rmSync(root, { recursive: true, force: true }) })
  useLang('zh')
  process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = root
  const cwd = join(root, 'worktrees', 'project'), date = join(root, 'sessions/2026/12/21')
  mkdirSync(date, { recursive: true })
  writeFileSync(join(date, 'rollout-12345678-1111-2222-3333-123456789abc.jsonl'), JSON.stringify({ type: 'session_meta', payload: { cwd } }))
  const rows = inventory([]), peer = receive(snapshot(rows, 'Mini'), join(root, 'devices'))
  assert.equal(peer.rows[0].folderIssue, 'missing')
  assert.ok(!JSON.stringify(peer).includes(root))
  for (const picker of [shell.inventoryPicker('all', rows), shell.inventoryPicker('devices', [], [peer])]) {
    const lines = shell.footer({ ...shell.newState('me'), rows: 18, picker }, 80).lines
    assert.match(lines[0], /仅查看/)
    assert.match(lines.find(l => l.includes('◆')), /仅查看/)
    assert.match(lines.at(-2), /原工作目录不存在.*空格预览/)
    assert.doesNotMatch(lines.at(-2), /别处|占用|申请写入/)
    assert.ok(!shell.inventoryAction(picker, { name: 'text', text: 'w' }))
    assert.equal(shell.inventoryAction(picker, { name: 'enter' }), 'read-only')
  }
  mkdirSync(cwd, { recursive: true })
  const previous = shell.inventoryPicker('devices', [], [peer])
  previous.problem = 'Old folder warning'
  const current = snapshot(inventory([]), 'Mini')
  assert.equal(current.rows[0].folderIssue, undefined)
  const refreshed = shell.inventoryPicker('devices', [], [current], '', previous.device, previous)
  assert.ok(!refreshed.problem)
  assert.equal(refreshed.items[refreshed.index].row.ref, peer.rows[0].ref)
})

test('only a verified main checkout can resume a deleted Codex worktree, always read-only', async t => {
  const { execFileSync } = await import('node:child_process')
  const { nativeCommand } = await import('../src/remote.js')
  const { useLang } = await import('../src/lang.js')
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-readonly-'))), env = { ...process.env }
  t.after(() => { useLang('en'); process.env = env; rmSync(root, { recursive: true, force: true }) })
  useLang('zh')
  process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = root
  const main = join(root, 'demo'), cwd = join(main, '.worktrees', 'gone'), date = join(root, 'sessions/2026/12/21')
  const origin = 'https://forge.test/team/demo.git', key = '12345678-1111-2222-3333-123456789abc'
  execFileSync('git', ['init', '-q', main])
  execFileSync('git', ['-C', main, 'remote', 'add', 'origin', origin])
  mkdirSync(date, { recursive: true })
  const log = join(date, 'rollout-' + key + '.jsonl')
  writeFileSync(log, JSON.stringify({ type: 'session_meta', payload: { cwd, git: { branch: 'old', repository_url: origin } } }))
  utimesSync(log, 1, 1)
  const rows = inventory([]), peer = receive(snapshot(rows, 'Mini'), join(root, 'index'))
  assert.equal(rows[0].folderIssue, 'missing')
  assert.equal(peer.rows[0].projectReadOnly, true)
  assert.ok(!JSON.stringify(peer).includes(root))
  const { ref } = peer.rows[0]
  for (const p of [shell.inventoryPicker('all', rows), shell.inventoryPicker('devices', [], [peer])]) {
    const lines = shell.footer({ ...shell.newState('me'), rows: 18, picker: p, sessionAccess: 'full' }, 90).lines.join('\n')
    assert.match(lines.split('\n').find(l => l.includes('◆')), /空闲/)
    assert.doesNotMatch(lines, /项目只读|仅查看/)
    assert.match(lines, /回车.*续聊.*不能改文件.*原目录.*主目录.*分支/)
    assert.doesNotMatch(lines, /Full Access|目录缺失/)
    for (const access of ['read-only', 'full']) {
      assert.equal(shell.inventoryAction(p, { name: 'enter' }, access), 'project-read-only')
      assert.ok(!shell.inventoryAction(p, { name: 'text', text: 'w' }, access))
    }
  }
  const open = (mode = 'project-read-only') => nativeCommand(rows, { ref, mode }, 'full', () => false)
  assert.equal(open().cwd, main)
  assert.deepEqual(open().args, ['resume', '--no-daemon', '--sandbox', 'read-only', '--ask-for-approval', 'never', '-C', main, key])
  for (const mode of ['workspace-write', 'full']) assert.throws(() => open(mode), { status: 26 })
  const held = nativeCommand(rows, { ref, mode: 'project-read-only' }, false, () => true)
  assert.deepEqual(held.args.slice(-3), ['view', 'codex', key])
  execFileSync('git', ['-C', main, 'remote', 'set-url', 'origin', 'https://forge.test/other/demo.git'])
  assert.throws(() => open(), { status: 26 })
  assert.ok(!inventory([])[0].projectReadOnly)
  mkdirSync(cwd, { recursive: true })
  assert.ok(!inventory([])[0].folderIssue)
  assert.equal(open('read-only').cwd, cwd)
})

test('archives use the title from Codex, with paths and secrets removed from the shared index', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shoal-archive-')), env = { ...process.env }
  process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = dir
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }) })
  mkdirSync(join(dir, 'archived_sessions'))
  writeFileSync(join(dir, 'archived_sessions', 'test.jsonl'), JSON.stringify({ type: 'session_meta', payload: { cwd: dir } }))
  writeFileSync(join(dir, 'session_index.jsonl'), JSON.stringify({ id: 'test', thread_name: 'Archived task /Users/example/private sk-' + 'x'.repeat(32) }))
  const rows = snapshot(inventory([])).rows
  assert.equal(rows.length, 1)
  assert.equal(rows[0].archived, true)
  assert.match(rows[0].title, /Archived task/)
  assert.doesNotMatch(JSON.stringify(rows), /example|xxxx|private/)
})

test('device exchange waits for a complete index even over a slow SSH pipe', async t => {
  const { spawn } = await import('node:child_process')
  const { once } = await import('node:events')
  const { fileURLToPath } = await import('node:url')
  const dir = mkdtempSync(join(tmpdir(), 'shoal-pipe-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const child = spawn(process.execPath, [fileURLToPath(new URL('../bin/shoal.js', import.meta.url)), 'devices', 'exchange'], {
    env: { HOME: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, PATH: '' } })
  const done = once(child, 'close')
  let out = ''
  child.stdout.on('data', b => { out += b })
  child.stdin.on('error', () => {})
  child.stdin.write('{"device":"other",')
  await new Promise(resolve => setTimeout(resolve, 300))
  child.stdin.end('"rows":[]}')
  assert.equal((await done)[0], 0)
  assert.deepEqual(JSON.parse(out).rows, [])
})

test('a separate Shoal home keeps paired devices in its own private index', async t => {
  const { execFileSync } = await import('node:child_process')
  const dir = mkdtempSync(join(tmpdir(), 'shoal-profiles-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = new URL('../src/inventory.js', import.meta.url).href
  const run = (profile, code) => execFileSync(process.execPath, ['--input-type=module', '-e',
    'import { receive, peers } from ' + JSON.stringify(file) + '; ' + code + '; console.log(peers().length)'],
  { env: { ...process.env, HOME: dir, SHOAL_HOME: join(dir, profile) }, encoding: 'utf8' }).trim()
  assert.equal(run('daily', 'receive({device:"mini",rows:[]})'), '1')
  assert.equal(run('demo', ''), '0')
})

test('generic network hostnames resolve to one registered computer without changing named peers', () => {
  assert.equal(computer('bogon', 'laptop'), 'laptop')
  assert.equal(computer('localhost.local', 'laptop'), 'laptop')
  assert.equal(computer('Mac-mini.local', 'mac-mini'), 'Mac-mini')
  assert.equal(computer('localhost', ''), 'localhost')
  assert.equal(computer('bogon', '/Users/private/name'), '…')
})

test('a repository stays together across deleted worktrees and clients, without merging unrelated names or leaking origins', async t => {
  const { execFileSync } = await import('node:child_process')
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-roots-'))), env = { ...process.env }
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }) })
  process.env.CLAUDE_CONFIG_DIR = process.env.CODEX_HOME = dir
  const main = join(dir, 'app'), logs = join(dir, 'sessions/2026/12/22'), claude = join(dir, 'projects/app')
  for (const folder of [main, logs, claude]) mkdirSync(folder, { recursive: true })
  execFileSync('git', ['init', '-q', main])
  execFileSync('git', ['-C', main, 'remote', 'add', 'origin', 'git@forge.test:team/app.git'])
  writeFileSync(join(claude, 'local.jsonl'), JSON.stringify({ type: 'user', cwd: main, message: { content: 'Main' } }))
  const log = (key, tree, url, source = 'vscode') => {
    const payload = { cwd: join(dir, 'worktrees', tree, 'app'), source, git: { repository_url: url } }
    writeFileSync(join(logs, 'rollout-' + key + '.jsonl'), JSON.stringify({ type: 'session_meta', payload }) + '\n' +
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Repeated question' } }))
  }
  log('a-child', 'old', undefined, { subagent: { thread_spawn: { parent_thread_id: 'private-id' } } })
  log('main-thread', 'old', 'https://someone:private@forge.test/team/app.git')
  log('other-tree', 'other', 'ssh://git@forge.test/team/app')
  log('another-host', 'unrelated', 'https://other.test/team/app')
  log('different-owner', 'fork', 'git@forge.test:other/app.git')
  log('no-remote', 'unknown')
  const rows = inventory([]), group = key => rows.find(r => r.key === key || r.key === 'rollout-' + key).group
  assert.equal(rows.length, 7)
  assert.equal(rows.find(r => r.key === 'rollout-main-thread').projectReadOnly, true)
  assert.ok(!rows.find(r => r.key === 'rollout-another-host').projectReadOnly)
  assert.ok(!rows.find(r => r.key === 'rollout-different-owner').projectReadOnly)
  assert.equal(new Set(rows.map(r => r.group)).size, 4)
  for (const key of ['a-child', 'main-thread', 'other-tree']) assert.equal(group(key), group('local'))
  const peer = receive(snapshot(rows, 'Mini'), join(dir, 'peer'))
  assert.equal(peer.rows.filter(r => r.subagent).length, 1)
  assert.doesNotMatch(JSON.stringify(peer), /private|forge\.test|someone|worktrees|\.git|a-child|main-thread|\.jsonl/)
  const clone = join(dir, 'fresh')
  execFileSync('git', ['init', '-q', clone])
  execFileSync('git', ['-C', clone, 'remote', 'add', 'origin', 'https://forge.test/team/app.git'])
  const watcher = observeInventory(() => [], clone)
  t.after(watcher.close)
  const marked = watcher.read()
  assert.deepEqual(marked.filter(r => r.current).map(r => r.group), Array(4).fill(group('local')))
  assert.ok(snapshot(marked).rows.every(r => !('current' in r)))
  writeFileSync(join(claude, 'clone.jsonl'), JSON.stringify({ type: 'user', cwd: clone, message: { content: 'Second clone' } }))
  assert.ok(!inventory([]).find(r => r.key === 'rollout-main-thread').projectReadOnly)
})

test('only explicit Codex subagents fold by default, with an accessible toggle even when a filter matches only children', () => {
  const make = (key, subagent, title = 'Same') => ({ kind: 'codex', key, group: 'one', project: 'WeAgentChat', subagent, at: 1000, title })
  const rows = [make('child', true, 'Nested'), make('first'), make('second')]
  const mini = snapshot(rows, 'Mini')
  const start = shell.inventoryPicker('devices', rows, [mini], '', 'Mac')
  assert.deepEqual(start.items.map(x => x.device), ['Mac', 'Mac', 'Mini', 'Mini'])
  assert.deepEqual(start.items.filter(x => x.first).map(x => x.label), ['WeAgentChat', 'WeAgentChat'])
  const view = p => shell.footer({ ...shell.newState('ada'), rows: 18, picker: p }, 74).lines.join('\n')
  assert.match(view(start), /A show subagents/)
  start.index = 1
  const expanded = shell.toggleSubagents(start)
  assert.equal(expanded.items.length, 6)
  assert.equal(expanded.items[expanded.index].row.key, 'second')
  assert.match(view(expanded), /Subagent/)
  const refresh = shell.inventoryPicker('devices', rows, [mini], '', 'Mac', expanded)
  assert.equal(refresh.items.length, 6)
  assert.equal(shell.toggleSubagents(refresh).items.length, 4)
  const filtered = shell.inventoryPicker('devices', rows, [mini], 'mini nested', 'Mac')
  assert.equal(filtered.items.length, 0)
  assert.match(view(filtered), /A show subagents/)
  const only = shell.toggleSubagents(filtered)
  assert.equal(only.items.length, 1)
  assert.equal(only.items[0].device, 'Mini')
  assert.equal(only.items[0].row.key, undefined)
})
