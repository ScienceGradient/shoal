// The first screen as it moves: what a session does now read off its log, the lanes and their fish, the rows to choose.
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { difference, reported, reporter } from '../src/devices.js'
import { snapshot } from '../src/inventory.js'
import { newSea, swim, water } from '../src/lanes.js'
import { leftOf, plansHere, resetsAt } from '../src/plans.js'
import { actOf, activity, livePart } from '../src/live.js'
import { strip, width } from '../src/term.js'

const now = Date.now(), stamp = ago => new Date(now - ago).toISOString()
const lines = list => list.map(o => JSON.stringify(o) + '\n').join('')

test('what a session does now, off its log: read on from where it was, by kind, with a file’s name and nothing else of it', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shoal-live-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const claude = join(dir, 'a.jsonl'), use = (name, input) => ({ type: 'assistant', timestamp: stamp(1000), message: { content: [{ type: 'tool_use', name, input }] } })
  writeFileSync(claude, lines([{ type: 'user', timestamp: stamp(240_000), message: { content: 'fix it' } }, use('Edit', { file_path: '/Users/someone/secret-place/shell.js' })]))
  const a = activity('claude-code', claude, now)
  assert.deepEqual([a.doing, a.since], [{ act: 'edit', file: 'shell.js' }, now - 240_000])
  assert.match(a.pulse, /^0{9}2?0*[0-7]*2$/); assert.equal(a.pulse.length, 14)
  // half a line is not read yet; the rest of it is once it has come
  const more = lines([use('Bash', { command: 'cd /x && npm test -- a' })])
  appendFileSync(claude, more.slice(0, 40))
  assert.equal(activity('claude-code', claude, now).doing.act, 'edit')
  appendFileSync(claude, more.slice(40))
  assert.deepEqual(activity('claude-code', claude, now).doing, { act: 'test' })
  appendFileSync(claude, lines([{ type: 'assistant', timestamp: stamp(0), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }]))
  assert.equal(activity('claude-code', claude, now).doing, undefined, 'its turn is over')

  const codex = join(dir, 'b.jsonl'), event = (type, payload) => ({ type, timestamp: stamp(500), payload })
  writeFileSync(codex, lines([event('event_msg', { type: 'task_started' }), event('response_item', { type: 'custom_tool_call', name: 'exec', input: 'await tools.exec_command({cmd:"rg -n token src"})' })]))
  assert.deepEqual(activity('codex', codex, now).doing, { act: 'search' })
  assert.deepEqual(actOf('apply_patch', '*** Begin Patch\n*** Update File: src/a/b.ts\n'), { act: 'edit', file: 'b.ts' })
  assert.deepEqual(actOf('Bash', { command: 'curl -H "authorization: x" https://a.example' }), { act: 'run' })
  assert.deepEqual(activity('codex', join(dir, 'none.jsonl'), now), {})
})

test('the other computers are told it only while its person looks, and only what is known here', async () => {
  const ref = 'a'.repeat(64), row = { kind: 'codex', key: '01234567-89ab-cdef-0123-456789abcdef', at: now, state: 'working', project: 'Tide', group: 'b'.repeat(64), title: 'x', doing: { act: 'edit', file: '/a/b/c.js', said: 'no' }, since: now, pulse: '00000000000123' }
  assert.deepEqual(livePart({ doing: { act: 'nonsense' }, since: 'x', pulse: '9' }), {})
  assert.deepEqual(snapshot([row]).rows[0].doing, { act: 'edit', file: 'c.js' })
  assert.equal(snapshot([{ ...row, state: 'idle' }]).rows[0].doing, undefined)
  assert.equal([...reported([row], ref).values()][0].doing, undefined)
  const sent = []
  let watched = true
  const report = reporter({ read: () => [row], key: ref, name: () => 'mac', self: () => ({}), post: async b => { sent.push(b); return { watched } } })
  await report(); await report(); watched = false; await report(); await report()
  assert.deepEqual(sent.map(b => b.rows[0] && !!b.rows[0].doing), [false, true, undefined, false], 'told once looked at, taken back once not')
  assert.deepEqual(difference(new Map([['x', row]]), new Map([['x', row]])).rows, [])
})

test('the fish: one that works swims, a busy one faster, one that waits stands still; a lane never grows past its width', () => {
  const sea = newSea(), fish = [{ id: 'slow', pulse: '0'.repeat(14) }, { id: 'fast', pulse: '7'.repeat(14) }, { id: 'waits', still: true }]
  swim(sea, [fish], 300)
  const from = new Map(sea.at)
  for (let i = 0; i < 20; i++) { assert.equal(swim(sea, [fish], 300), true); assert.ok(width(strip(water(sea, fish, 60))) <= 60) }
  const went = id => (sea.at.get(id) - from.get(id) + 306) % 306
  assert.ok(went('fast') > went('slow') && went('slow') > 0)
  assert.equal(sea.at.has('waits'), false)
  assert.equal(swim(sea, [[fish[2]]], 60), false, 'nothing works: nothing moves')
})

test('the first screen: a race of this project until one of its results is taken, and who could go on for a plan that is used up', async () => {
  const { deviceName } = await import('../src/home.js'), sh = await import('../src/shell.js'), st = sh.newState('juno'), used = (client, n) => ({ name: client, owner: 'juno', client, device: deviceName(), online: true, quota: { windows: [{ name: 'week', used: n }] } })
  const race = { id: 'abcdef01', root: '/w', task: 'Round once\nand no more', at: now - 60_000, lanes: [{ n: 1, kind: 'claude-code', state: 'running', steps: 7 }, { n: 2, kind: 'codex', state: 'done', files: [{ name: 'a' }], passed: true }] }
  Object.assign(st, { cols: 120, rows: 44, races: [race], loaded: true, project: { dir: '/w', sessions: [{ kind: 'claude-code', key: 'x' }] } })
  st.catalog = sh.inventoryPicker('devices', [], [], '', 'mac')
  st.spaces = [{ login: 'lab', people: [], groups: [], agents: [used('claude-code', 94), used('codex', 20)] }]
  const text = () => sh.homeLayout(st, now).lines.map(strip).join('\n')
  assert.match(text(), /▌Race\n[^\n]*><?[^\n]*\n {2}Round once +Claude Code 7… {2}Codex ✓/)
  assert.deepEqual(sh.homeLayout(st, now).picks.map(p => p.race), ['abcdef01'])
  assert.match(text(), /◆ Claude Code has 6% left: \/switch has Codex go on with your last session/)
  race.taken = 2; st.spaces[0].agents[1].quota.windows[0].used = 95
  assert.doesNotMatch(text(), /Race|\/switch/)
})

test('the first screen: what waits on top, a lane for each computer at work, the rows that lead somewhere', async () => {
  const sh = await import('../src/shell.js'), st = sh.newState('juno')
  st.spaces = [{ login: 'lab', people: [], groups: [], agents: [{ name: 'j', owner: 'juno', client: 'codex', device: 'mac.local', online: true, quota: { windows: [{ name: 'week', used: 66 }] } }] }]
  const row = (title, state, o = {}) => ({ group: 'g', project: 'Tide', title, state, at: now, kind: 'codex', ref: title, ...o })
  st.catalog = sh.inventoryPicker('devices', [row('one', 'working', { doing: { act: 'edit', file: 'shell.js' }, since: now - 4 * 60_000, pulse: '00000000123454' }), row('old', 'idle')],
    [{ device: 'mini', online: true, rows: [row('two', 'waiting')] }, { device: 'away', online: false, rows: [row('three', 'working')] }], '', 'mac')
  st.asks = [{ id: 12, agent: 'j', text: 'Bash npm publish' }]
  Object.assign(st, { cols: 120, rows: 44 })
  const { lines: rows, picks, lanes } = sh.homeLayout(st, now), text = rows.map(strip)
  assert.match(text.join('\n'), /2 computers here · 1 at work · 2 wait for you[\s\S]*▌Waiting for you\n {2}◆ j {2}Bash npm publish +y allow · n deny\n {2}◆ {2}two +mini\n/)
  // what every row shares (the project, the client) is said once, over the recent ones; each row says what tells it apart
  assert.match(text.join('\n'), /▌Recent sessions {2}Tide · Codex\n {2}just now +old +mac\n {2}just now +three +away\n/)
  assert.match(text.join('\n'), /▌mac +Codex ███░░░░░ 34%\n[^\n]*\n {2}one +▁+\S+ {2}editing shell\.js · 4 min\n/)
  assert.match(text.join('\n'), /▌away {2}offline · last just now/)
  assert.equal(lanes.length, 2)
  assert.deepEqual(picks.map(p => p.id.split(' ').at(-1)), ['12', 'two', 'one', 'old', 'three'])
  for (const p of picks) assert.match(text[p.line], new RegExp(p.ask ? 'npm publish' : p.item.row.title))
  st.chosen = picks[2].id
  assert.match(strip(sh.homeLines(st, now)[picks[2].line]), /^› one/)
  for (const [cols, high] of [[30, 12], [46, 16], [80, 24], [100, 30], [200, 60]]) {
    Object.assign(st, { cols, rows: high })
    const l = sh.homeLayout(st, now)
    assert.ok(l.lines.length + sh.footer(st, cols, now).lines.length <= high && l.lines.every(x => width(x) < cols), `${cols}x${high}`)
    assert.ok([...l.picks, ...l.lanes].every(x => x.line < l.lines.length))
  }
})

test('a fish is as far along its lane as its turn is long, with its name beside it where there is room; one that is done swims out', () => {
  const sea = newSea(), fish = [{ id: 'new', far: 0.1, name: 'short turn' }, { id: 'old', far: 0.9, name: '修登录页的报错信息和别的很多很多东西' }, { id: 'waits', still: true, name: 'asks' }]
  for (let i = 0; i < 80; i++) { assert.equal(swim(sea, [fish], 100), true); assert.ok(width(strip(water(sea, fish, 100))) <= 100) }
  assert.ok(Math.abs(sea.at.get('new') - (6 + 0.1 * 93)) < 1 && Math.abs(sea.at.get('old') - (6 + 0.9 * 93)) < 1, 'each came to its place from the left')
  const row = strip(water(sea, fish, 100))
  assert.match(row, /><\(\('> short turn /); assert.match(row, /修登录页的报错 >.\(\('>|>.\(\('> 修登录页的报错/, 'a name is cut to what a glance takes')
  assert.ok(row.indexOf('short turn') < row.indexOf('修登录页'))
  // two as far along as each other are side by side, not one over the other
  const pair = [{ id: 'a', far: 1 }, { id: 'b', far: 1 }, { id: 'c', far: 0.99 }], sea2 = newSea()
  for (let i = 0; i < 80; i++) swim(sea2, [pair], 60)
  assert.equal(strip(water(sea2, pair, 60)).match(/>.\(\('>/g).length, 3)
  const done = [{ id: 'old', leaving: true, name: 'gone' }]
  let steps = 0
  while (swim(sea, [done], 100)) assert.ok(++steps < 60)
  assert.ok(steps > 2 && !/[<>(]/.test(strip(water(sea, done, 100))), 'out of the lane, and it stays out')
})

test('what is left of a plan: a window that has reset says nothing, whatever its time is given as; this computer’s is read off its clients', async t => {
  assert.deepEqual(['2026-12-27T09:00:00+00:00', 1798326000, 1798326000000, null, 'soon'].map(v => resetsAt({ resets_at: v })), [Date.parse('2026-12-27T09:00:00Z'), 1798326000000, 1798326000000, null, null])
  assert.equal(leftOf([{ name: '5h', used: 99, resets_at: new Date(now - 1000).toISOString() }, { name: 'week', used: 40, resets_at: new Date(now + 3_600_000).toISOString() }, { name: 'week', used: 55 }], now), 45)
  assert.equal(leftOf([{ name: '5h', used: 99, resets_at: Math.floor(now / 1000) - 5 }], now), null)
  const dir = mkdtempSync(join(tmpdir(), 'shoal-plans-')), env = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  t.after(() => { for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v); rmSync(dir, { recursive: true, force: true }) })
  Object.assign(process.env, { CODEX_HOME: join(dir, 'codex'), CLAUDE_CONFIG_DIR: join(dir, 'claude') })
  assert.deepEqual(await plansHere(now, false), {}, 'no client was ever used here')
  const day = join(dir, 'codex', 'sessions', '2026', '12', '22')
  mkdirSync(day, { recursive: true }); mkdirSync(join(dir, 'claude'))
  const limits = { type: 'event_msg', payload: { type: 'token_count', rate_limits: { plan_type: 'plus', primary: { used_percent: 12, window_minutes: 300, resets_at: Math.floor(now / 1000) + 600 }, secondary: { used_percent: 35, window_minutes: 10080, resets_at: Math.floor(now / 1000) + 86_400 } } } }
  writeFileSync(join(day, 'rollout-a.jsonl'), lines([limits]))
  writeFileSync(join(day, 'rollout-b.jsonl'), lines([{ type: 'event_msg', payload: { type: 'token_count', rate_limits: null } }])) // a subagent's: newer, and it names no plan
  writeFileSync(join(dir, 'claude', '.claude.json'), JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: now - 60_000, utilization: { limits: [{ kind: 'session', percent: 2, resets_at: new Date(now + 600_000).toISOString() }, { kind: 'weekly_all', percent: 24, resets_at: new Date(now + 86_400_000).toISOString() }] } } }))
  const here = await plansHere(now, false)
  assert.deepEqual([leftOf(here.codex, now), leftOf(here['claude-code'], now)], [65, 76])
})

test('the first screen: sessions of one name are one row, a program’s own are left out, the row chosen says its keys, and a short window keeps its rows', async () => {
  const sh = await import('../src/shell.js'), st = sh.newState('juno')
  const row = (title, o = {}) => ({ group: 'g', project: 'Tide', title, state: 'idle', at: now - 60_000, kind: 'claude-code', ref: title + (o.n || ''), ...o })
  st.spaces = [{ login: 'lab', people: [{ login: 'juno', online: true }, { login: 'ada', name: '林夏', online: true }, { login: 'bob', online: false }], agents: [{ name: 'ada-bot', owner: 'ada', state: 'busy', online: true }],
    groups: [{ id: 1, name: 'general', at: now - 300_000, sender: 'ada', preview: 'tests are green' }, { id: 2, name: 'design', at: now - 60_000, sender: 'ada', preview: 'new here', unread: true }] }]
  st.catalog = sh.inventoryPicker('devices', [row('Fix the sign-in page'), row('Fix the sign-in page', { n: 2, at: now - 120_000 }), row('Fix the sign-in page', { n: 3, at: now - 180_000 }), row('Only reply READY', { headless: true }), row('Other work', { kind: 'codex' })], [], '', 'mac')
  Object.assign(st, { cols: 120, rows: 50, loaded: true, home: true, plans: { 'claude-code': [{ name: 'week', used: 26, resets_at: new Date(now + 3_600_000).toISOString() }] } })
  const l = sh.homeLayout(st, now), text = l.lines.map(strip).join('\n')
  assert.match(text, /▌Recent sessions {2}Tide\n {2}just now +Fix the sign-in page {2}3 sessions +Claude Code\n {2}just now +Other work +Codex\n/)
  assert.doesNotMatch(text, /READY/)
  assert.match(text, /▌mac {2}idle · last just now +Claude Code ██████░░ 74%/, 'read off this computer’s own client, with no agent of it in any space')
  // with rows to spare a space says who is there and the last word of its groups; the new one stands under Unread
  assert.match(text, /▌Unread\n {2}#design {2}new {2}林夏: new here · lab/)
  assert.match(text, /▌Team spaces[^\n]*\n {2}lab {2}2 of 3 people here · 1 agent online\n {4}● you · 林夏 {3}◆ ada-bot busy\n {4}#general {2}林夏: tests are green · 5m ago/)
  const many = l.picks.find(p => p.more), group = l.picks.find(p => p.id.startsWith('group '))
  assert.equal(many.more, 3); assert.equal(group.talk.name, 'general')
  assert.equal(strip(sh.pickHint(many, 80)), 'Enter all 3 · Space preview · ↑↓ move · Esc back')
  assert.equal(strip(sh.pickHint({ id: 'x', item: { info: { local: false } } }, 80)), 'Enter open · Space preview · D hand it a task · ↑↓ move · Esc back')
  assert.equal(strip(sh.pickHint({ id: 'ask 1', ask: {} }, 24)), 'y allow · n deny')
  Object.assign(st, { chosen: many.id, hint: many })
  assert.match(strip(sh.footer(st, 120, now).lines.at(-3)), /^› Enter all 3 · Space preview · ↑↓ move · Esc back$/)
  Object.assign(st, { cols: 80, rows: 24, chosen: null })
  assert.match(strip(sh.homeLayout(st, now).lines[0]), /▄▄██████▄▖ {3}Shoal v/, 'the mark in full where what the screen holds leaves it the rows')
  st.rows = 17
  assert.match(strip(sh.homeLayout(st, now).lines[0]), /^ {2}><\(\('> {2}Shoal v\S+ · @juno · lab · /)
  assert.doesNotMatch(sh.homeLayout(st, now).lines.map(strip).join('\n'), /● you/, 'no rows to spare: the spaces in a line each')
})

test('the first screen: a session that has just ended is marked done where it ran, then is a recent one; what has just come is marked for a moment', async () => {
  const sh = await import('../src/shell.js'), st = sh.newState('juno')
  const row = (title, state) => ({ group: 'g', project: 'Tide', title, state, at: now, kind: 'codex', ref: title })
  const list = state => sh.inventoryPicker('devices', [row('one', state), row('old', 'idle')], [], '', 'mac')
  Object.assign(st, { cols: 100, rows: 40, loaded: true, spaces: [], catalog: list('working') })
  assert.equal(sh.homeNews(st, now), 0, 'the first look marks nothing')
  st.catalog = list('idle')
  assert.equal(sh.homeNews(st, now + 1000), 8000)
  let l = sh.homeLayout(st, now + 1000), text = l.lines.map(strip).join('\n')
  assert.match(text, /▌mac *\n[^\n]*\n {2}✓ one +just finished\n\n▌Recent sessions {2}Tide · Codex\n {2}just now +old\n/)
  assert.deepEqual(l.lanes[0].fish, [{ id: 'mac one', leaving: true }])
  assert.equal(sh.homeNews(st, now + 9100), 0)
  text = sh.homeLayout(st, now + 9100).lines.map(strip).join('\n')
  assert.match(text, /▌mac {2}idle[^\n]*\n\n▌Recent sessions[^\n]*\n {2}just now +one\n {2}just now +old\n/)
  // a question that comes while the screen is up: wiped in from the left, marked, and then a row as any other
  st.asks = [{ id: 7, agent: 'j', text: 'Bash npm publish' }]
  assert.equal(sh.homeNews(st, now + 10_000), 2600)
  const at = ms => strip(sh.homeLayout(st, now + 10_000 + ms).lines.find(x => /npm|▸/.test(strip(x))) || '')
  assert.ok(width(at(40)) < width(at(200)) && width(at(200)) < width(at(400)), 'drawn in from the left')
  assert.match(at(400), /^▸ ◆ j {2}Bash npm publish +y allow · n deny$/)
  assert.equal(sh.homeNews(st, now + 12_700), 0)
  assert.match(at(2700), /^ {2}◆ j {2}Bash npm publish/)
})
