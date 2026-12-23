import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { sha256 } from '../src/sessions.js'
import { ENTRY } from '../src/home.js'
import { inventory, peers, receive, snapshot, sshArgs } from '../src/inventory.js'
import { footer, inventoryAction, inventoryPicker, newState } from '../src/shell.js'
import { useLang } from '../src/lang.js'

const row = { kind: 'codex', key: randomUUID(), cwd: '/private/work', at: 1, project: 'test', group: 'a'.repeat(64), title: 'same', state: 'idle' }
const other = { ...row, key: randomUUID() }
const event = type => JSON.stringify({ type: 'event_msg', payload: { type } }) + '\n'
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-watch-')))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const date = join(dir, 'sessions/2026/12/22')
  mkdirSync(date, { recursive: true })
  const file = join(date, 'rollout-' + row.key + '.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { cwd: dir } }) + '\n' + event('task_started'))
  return { dir, file }
}

test('a completed or aborted Codex turn stops showing as working without waiting two minutes', t => {
  const { dir, file } = fixture(t)
  const env = { ...process.env }
  t.after(() => { process.env = env })
  process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = dir
  for (const [type, state] of [['task_complete', 'idle'], ['turn_started', 'working'], ['turn_aborted', 'idle'], ['task_started', 'working']]) {
    appendFileSync(file, event(type))
    assert.equal(inventory([])[0].state, state)
  }
})

test('an idle source skips scans, checks running agents at 2s and reconciles at 30s', async t => {
  const { dir } = fixture(t)
  const env = { ...process.env }
  t.after(() => { process.env = env })
  process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = dir
  const { observeInventory } = await import('../src/inventory.js')
  let calls = 0, running = []
  const source = observeInventory(() => { calls++; return running })
  t.after(() => source.close())
  const now = Date.now(), initial = source.read(now)
  assert.equal(source.read(now + 29999), initial)
  assert.equal(calls, 1)
  running = [{ sessionId: other.key, status: 'busy', startedAt: now }]
  assert.ok(source.read(now + 30000).some(r => r.key === other.key && r.state === 'working'))
  running = [{ ...running[0], status: 'waiting' }]
  source.read(now + 31999)
  assert.equal(calls, 2)
  assert.ok(source.read(now + 32000).some(r => r.key === other.key && r.state === 'waiting'))
})

test('first launch creates the log root after the watcher starts, and symlinks never add extra sessions', async t => {
  const { dir, file } = fixture(t)
  const env = { ...process.env }
  t.after(() => { process.env = env })
  const home = join(dir, 'unconfigured')
  process.env.CODEX_HOME = process.env.CLAUDE_CONFIG_DIR = home
  const { observeInventory } = await import('../src/inventory.js')
  const source = observeInventory(() => [])
  t.after(() => source.close())
  assert.deepEqual(source.read(), [])
  const date = join(home, 'sessions/2026/12/22')
  mkdirSync(date, { recursive: true })
  writeFileSync(join(date, 'rollout-' + row.key + '.jsonl'), event('task_started'))
  const until = Date.now() + 2700
  while (!source.read().length && Date.now() < until) await sleep(80)
  assert.equal(source.read()[0]?.key, row.key)
  if (process.platform !== 'win32') {
    symlinkSync(file, join(date, 'rollout-' + other.key + '.jsonl'))
    await sleep(550)
    assert.equal(source.read().length, 1)
  }
})

test('a heartbeat updates freshness without replacing unchanged rows', t => {
  const { dir } = fixture(t)
  const device = 'Laptop'
  receive(snapshot([row], device), dir, true)
  const before = peers(dir)
  const time = new Date(Date.now() + 4000)
  utimesSync(join(dir, sha256(device) + '.json'), time, time)
  const after = peers(dir, before)
  assert.ok(after[0].synced > before[0].synced)
  assert.equal(after[0].rows, before[0].rows)
  receive(snapshot([other], device), dir, true)
  assert.notEqual(peers(dir, after)[0].rows[0].ref, before[0].rows[0].ref)
})

test('live list preserves preview and exact write target across reordering, drops confirmation on removal and goes offline at 15s', () => {
  useLang('en')
  const now = Date.now()
  const list = (rows, p) => inventoryPicker('devices', [], [{ ...snapshot(rows, 'Mini'), synced: now, live: true }], '', 'Mac', p)
  const p = list([row, other])
  p.index = 1
  p.peek = { title: 'same', notes: [], turns: [] }
  assert.equal(inventoryAction(p, { name: 'text', text: 'w' }), 'confirm')
  const q = list([other, row], p)
  assert.equal(q.index, 0)
  assert.equal(q.peek, p.peek)
  assert.equal(q.confirm, q.items[0])
  const next = list([row], q)
  assert.ok(!next.peek && !next.confirm)
  assert.ok(!inventoryAction(next, { name: 'text', text: 'y' }))
  const ui = ms => footer({ ...newState('me'), picker: next, rows: 12 }, 92, now + ms).lines.join('\n')
  assert.doesNotMatch(ui(14999), /offline/)
  assert.match(ui(15000), /offline/)
  assert.equal(inventoryAction(next, { name: 'enter' }), 'read-only')
})

test('ordered patches transmit only changed metadata and preserve equal anonymous rows', async () => {
  const { changes, applyChanges } = await import('../src/device-watch.js')
  const a = snapshot([row, other, { ...row, key: '' }, { ...row, key: '' }]).rows
  const b = [{ ...a[1], at: 3 }, a[0], a[3]]
  const patch = changes(a, b)
  assert.equal(patch.insert.length, 1)
  assert.deepEqual(applyChanges(a, patch), b)
  assert.deepEqual(applyChanges(b, changes(b, a)), a)
  assert.equal(changes(a, a), null)
  assert.throws(() => applyChanges(a, { remove: [999], insert: [] }))
  assert.throws(() => sshArgs('-bad', 'watch-peer'))
  assert.ok(sshArgs('mini', 'watch-peer').includes('BatchMode=yes'))
})

test('the SSH peer pushes file changes, accepts updates, refreshes and exits on EOF', { timeout: 15000 }, async t => {
  const { dir, file } = fixture(t)
  const child = spawn(process.execPath, [ENTRY, 'devices', 'watch-peer'], {
    env: { HOME: dir, SHOAL_HOME: dir, CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, SSH_CONNECTION: 'test', PATH: '' } })
  const done = once(child, 'close')
  t.after(() => child.kill())
  child.stdin.on('error', () => {})
  const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const read = async type => {
    for (;;) {
      const { value, done } = await frames.next()
      assert.ok(!done, 'connection ended before ' + type)
      assert.ok(!value.includes(dir) && !value.includes(row.key) && !value.includes('.jsonl'))
      const frame = JSON.parse(value)
      if (frame.type !== 'ping') { assert.equal(frame.type, type); return frame }
    }
  }
  const send = data => child.stdin.write(JSON.stringify(data) + '\n')
  const first = await read('snapshot')
  assert.equal(first.rows.length, 1)
  send({ type: 'snapshot', ...snapshot([row], 'Laptop') })
  const { changes, applyChanges } = await import('../src/device-watch.js')
  send({ type: 'update', ...changes(snapshot([row]).rows, snapshot([other]).rows) })
  const start = Date.now()
  appendFileSync(file, event('task_complete'))
  let rows = applyChanges(first.rows, await read('update'))
  assert.equal(rows[0].state, 'idle')
  assert.ok(Date.now() - start < 3000)
  const [peer] = peers(join(dir, 'session-devices'))
  assert.equal(peer.rows[0].ref, snapshot([other]).rows[0].ref)
  assert.equal(peer.live, true)
  const project = join(dir, 'projects/fresh')
  mkdirSync(project, { recursive: true })
  const log = join(project, other.key + '.jsonl')
  writeFileSync(log, JSON.stringify({ type: 'user', cwd: dir, message: { content: 'new conversation' } }))
  rows = applyChanges(rows, await read('update'))
  assert.ok(rows.some(r => r.kind === 'claude-code' && r.title === 'new conversation'))
  rmSync(log)
  rows = applyChanges(rows, await read('update'))
  assert.equal(rows.length, 1)
  writeFileSync(join(dir, 'session_index.jsonl'), JSON.stringify({ id: row.key, thread_name: 'renamed' }))
  rows = applyChanges(rows, await read('update'))
  assert.equal(rows[0].title, 'renamed')
  send({ type: 'refresh' })
  assert.deepEqual((await read('snapshot')).rows, rows)
  child.stdin.end()
  assert.equal((await done)[0], 0)
})
