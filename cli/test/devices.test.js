// A person's computers see each other's sessions through the site, with no SSH: two home folders signed in to one
// account stand for two computers.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { skip, teamSite } from './team-site.js'

const scratch = mkdtempSync(join(tmpdir(), 'shoal-devices-'))
Object.assign(process.env, { HOME: scratch, SHOAL_HOME: join(scratch, '.shoal') })
const { difference, otherComputers, reported, reporter, together } = await import('../src/devices.js')
const { computer, offline } = await import('../src/inventory.js')
const { inventoryPicker } = await import('../src/shell.js')
test.after(() => rmSync(scratch, { recursive: true, force: true }))

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const row = (n, more = {}) => ({ key: uuid(n), kind: 'codex', state: 'idle', at: 1_000_000, project: 'site', group: 'a'.repeat(64), branch: 'main', title: 'Task ' + n, cwd: '/Users/ada/secret', ...more })
const key = 'c'.repeat(32)

test('what is sent has no path, no subagent, and no guessable group for a folder that is no repository', () => {
  const sent = reported([row(1), row(2, { subagent: true }), row(3, { unnamed: true }), row(4, { key: 'not-a-uuid' })], key)
  assert.deepEqual([...sent.values()].map(r => r.title), ['Task 1', 'Task 3'])
  assert.ok(!JSON.stringify([...sent.values()]).includes('secret'))
  assert.equal([...sent.values()][0].group, 'a'.repeat(64))
  assert.notEqual([...sent.values()][1].group, 'a'.repeat(64))
})

test('only what changed is said again, and that a session is still at work once a minute', () => {
  const before = reported([row(1), row(2)], key)
  assert.deepEqual(difference(before, reported([row(1), row(2)], key)), { rows: [], remove: [] })
  assert.equal(difference(before, reported([row(1, { at: 1_030_000 }), row(2)], key)).rows.length, 0)
  assert.equal(difference(before, reported([row(1, { at: 1_060_000 }), row(2)], key)).rows.length, 1)
  assert.equal(difference(before, reported([row(1, { at: 1_001_000, state: 'working' }), row(2)], key)).rows.length, 1)
  assert.equal(difference(before, reported([row(1)], key)).remove.length, 1)
})

test('everything goes first, then changes, everything again when asked, and what failed is not taken as said', async () => {
  const posts = [], answers = [{ ok: true, watched: false }, { ok: true, watched: true }, { resend: true }, { ok: true }]
  let rows = [row(1)], down = false
  const report = reporter({ read: () => rows, key, name: () => 'mini', post: async b => { posts.push(b); if (down) throw new Error('down'); return answers.shift() } })
  assert.equal(await report(), false)
  rows = [row(1), row(2)]
  down = true
  await assert.rejects(report())
  down = false
  assert.equal(await report(), true)
  await report()
  assert.deepEqual(posts.map(p => [!!p.full, p.rows.length]), [[true, 1], [false, 1], [false, 1], [false, 0], [true, 2]])
})

test('one list of both ways: fresh over SSH as SSH has it, else as the site does, with names told apart', async () => {
  const now = Date.now(), have = []
  const answer = { devices: [{ key: 'k1', name: 'mini', version: 1, online: true, seen_at: now, rows: [] }, { key: 'k2', name: 'mini', version: 1, online: false, seen_at: now, rows: [] }] }
  const others = otherComputers(async path => { have.push(path); return answer })
  const first = await others()
  assert.deepEqual(first.map(d => [d.device, offline(d, now)]), [['mini', false], ['mini (2)', true]])
  answer.devices = answer.devices.map(({ rows, ...d }) => d)
  assert.equal((await others())[0].rows, first[0].rows, 'unchanged rows are the same array')
  assert.match(decodeURIComponent(have[1]), /have=k1\.1,k2\.1$/)
  const live = { device: 'Mini', rows: [], synced: now, live: true }
  assert.deepEqual(together([live], first, now)[0], { ...live, key: 'k1', pub: null, open: false })
  assert.equal(together([{ ...live, synced: now - 60_000 }], first, now)[0].key, 'k1')
  assert.equal(together([live], first, now).length, 2)
})

test('two computers signed in to one account list each other’s sessions, and switching off takes one away', { skip, timeout: 60_000 }, async t => {
  const s = await teamSite()
  const running = []
  t.after(async () => { for (const p of running) p.kill('SIGKILL'); await s.close() })
  const { ENTRY, confFile, save } = await import('../src/home.js')
  save(confFile(), { device: 'test' }) // same registered name as both s.home() fixtures, even on bogon or localhost
  const desk = (title, n) => {
    const home = s.home('ada-bot', 'codex')
    const dir = join(home, '.codex', 'sessions', '2026', '12', '22')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `rollout-2026-12-22T00-00-00-${uuid(n)}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: uuid(n), cwd: join(home, 'work') } }) + '\n' + JSON.stringify({ payload: { type: 'user_message', message: title } }) + '\n')
    const env = { HOME: home, PATH: process.env.PATH, TERM: 'dumb' }
    const cli = args => new Promise(done => {
      const p = spawn(process.execPath, [ENTRY, ...args], { env })
      let out = ''
      p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { out += b })
      p.on('close', code => done({ code, out }))
      running.push(p)
    })
    return { home, cli }
  }
  const mini = desk('Fix the login page', 1), air = desk('Retry the upload', 2)
  const ada = await s.web(s.ada)
  const list = async () => (await s.request(ada, '/api/devices')).json.devices
  const until = async f => { for (let i = 0; i < 100; i++) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 150)) } assert.fail('not in time') }
  const runs = [mini.cli(['devices', 'run']), air.cli(['devices', 'run'])]
  const both = await until(async () => { const d = await list(); return d.length === 2 && d.every(x => x.rows.length) && d })
  assert.deepEqual(both.map(d => [d.name, d.online, d.rows[0].title]).sort(), [[computer(), true, 'Fix the login page'], [computer(), true, 'Retry the upload']])
  assert.ok(!JSON.stringify(both).includes(mini.home))

  // as the shell shows them
  const seen = await otherComputers(async p => (await s.request(ada, p)).json)()
  const p = inventoryPicker('devices', [], together([], seen), '', 'desk')
  assert.deepEqual(p.items.map(i => i.row.title).sort(), ['Fix the login page', 'Retry the upload'])
  // both homes are on this one machine: the same name twice is told apart
  assert.deepEqual(p.devices.slice(1).map(d => d.name), [computer() + ' (2)', computer() + ' (3)'])
  assert.deepEqual((await s.request(await s.web(s.bob), '/api/devices')).json.devices, [])

  assert.match((await mini.cli(['devices', 'status'])).out, /reports its sessions/)
  assert.notEqual((await mini.cli(['devices', 'run'])).code, 0, 'one at a time')
  running[1].kill('SIGTERM')
  await runs[1]
  assert.equal(JSON.parse((await air.cli(['devices', 'off', '--json'])).out).data.removed, true)
  assert.deepEqual((await list()).map(d => d.rows[0].title), ['Fix the login page'])
  assert.match((await air.cli(['devices'])).out, /Switched off here/)
})
