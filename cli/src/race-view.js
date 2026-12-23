// The screen a race is watched on (race.js): a lane of water for each agent, its fish as far along as it has done things,
// the flag it reaches when it is done, and under them what the chosen one did. From here its person looks through the
// changes, takes a result, takes it back, or goes on talking with the one who made it. Leaving stops nobody.
import { pulseBars, water } from './lanes.js'
import { preferred, refusal, t, useLang } from './lang.js'
import { doingText } from './live.js'
import { Fail, done as print } from './out.js'
import { clientName } from './people.js'
import { launch, resumeCommand } from './project.js'
import { OVER, copyOf, drop, giveBack, halt, look, parseRace, patchOf, races, renew, rootOf, start, take, under } from './race.js'
import { flow, rich } from './rich.js'
import { between, fit, keyReader, plain, width } from './term.js'
import { bold, dim, green, lagoon, red, sand } from './ui.js'

const clock = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }
/** Its runner, numbered where the same client runs twice. */
export const runner = (race, lane) => { const same = race.lanes.filter(l => l.kind === lane.kind); return clientName(lane.kind) + (same.length > 1 ? ' ' + (same.findIndex(l => l.n === lane.n) + 1) : '') }
const sumOf = files => (files || []).reduce((a, f) => [a[0] + f.plus, a[1] + f.minus], [0, 0])
const counted = files => { const [plus, minus] = sumOf(files); return files?.length ? `${t(files.length === 1 ? '1 file' : '{n} files', { n: files.length })} ${green('+' + plus)} ${red('−' + minus)}` : '' }
/** How far along the lane: nobody knows how much there is to do, so each thing done brings it a little nearer to the
 * flag, and only being done brings it there. */
export const farAlong = lane => (lane.state === 'done' || lane.state === 'checking' ? (lane.state === 'done' ? 1 : 0.95) : 0.04 + 0.86 * (1 - Math.exp(-(lane.steps || 0) / 18)))
/** The places of those who arrived with something, in the order they did. */
export const places = race => new Map(race.lanes.filter(l => l.state === 'done' && l.files?.length && l.passed !== false).sort((a, b) => a.arrived - b.arrived).map((l, i) => [l.n, i + 1]))

function stateOf(race, lane) {
  const place = places(race).get(lane.n)
  switch (lane.state) {
    case 'starting': case 'preparing': return dim(t('getting its copy ready'))
    case 'running': return sand(lane.doing ? doingText(lane.doing) : t('thinking'))
    case 'checking': return sand(t('checking: {command}', { command: race.check }))
    case 'done': return !lane.files?.length ? dim(t('done, and changed nothing')) : lane.passed === false ? red('✗ ' + t('the check fails'))
      : green('✓ ' + (lane.passed ? t('the check passes') : t('done'))) + (place === 1 && race.lanes.filter(l => l.state === 'done').length > 1 ? sand('  ★ ' + (race.check ? t('first to pass') : t('first in'))) : '')
    case 'stopped': return dim(t('stopped'))
    default: return red('✗ ' + (lane.why === 'gone' ? t('its process ended') : failure(lane.why)))
  }
}
const failure = why => refusal(plain(why || '')) || t('it failed')

/** The rows of the race: {lines, foot}. */
export function raceLines(race, view, cols, rows, now = Date.now()) {
  const w = Math.min(cols - 1, 120), out = []
  const end = under(race) ? now : Math.max(...race.lanes.map(l => l.arrived || l.ended || race.at))
  out.push(between(lagoon('▌') + bold(fit(plain(race.task.split('\n')[0]), w - 12)), dim(clock(end - race.at)), w))
  if (race.check) out.push(dim('  ' + fit(t('then: {command}', { command: race.check }), w - 2)))
  const roomy = rows >= race.lanes.length * 4 + 9
  for (const [i, lane] of race.lanes.entries()) {
    if (roomy) out.push('')
    const on = i === view.at, taken = race.taken === lane.n
    const name = (on ? lagoon('› ') : '  ') + dim(lane.n + ' ') + (on ? bold : x => x)(runner(race, lane)) + '  ' + (taken ? green('✓ ' + t('taken: it is in your folder')) : stateOf(race, lane))
    out.push(between(name, dim(lane.since ? clock((lane.ended || now) - lane.since) : ''), w))
    const wide = w - 5, stands = ['failed', 'stopped'].includes(lane.state)
    out.push('  ' + padEnd(water(view.sea, [{ id: String(lane.n), still: stands || !!race.taken && !taken }], wide, i), wide) + (lane.state === 'done' && lane.files?.length && lane.passed !== false ? green('⚑') : dim('⚑')))
    const what = [lane.steps ? t(lane.steps === 1 ? '1 step' : '{n} steps', { n: lane.steps }) : '', counted(lane.files), dim(fit((lane.files || []).map(f => plain(f.name)).join('  '), Math.max(10, w - 44)))].filter(x => x && x !== dim(''))
    out.push(fit('    ' + what.join(dim(' · ')) + (lane.pulse && !OVER.includes(lane.state) && w >= 72 && !lane.files?.length ? '  ' + pulseBars(lane.pulse) : ''), w))
  }
  // what the chosen one says of it, or why the check fails
  const lane = race.lanes[view.at], foot = footOf(race, view, w), left = rows - out.length - foot.length - 2
  if (left >= 3) {
    const body = []
    if (!OVER.includes(lane.state) && lane.state !== 'checking') {
      const trail = (lane.trail || []).slice(-Math.min(left - 1, 12)) // what it did so far, the latest last
      body.push(...trail.map((s, i) => '  ' + dim(clock(s.at - lane.since).padStart(5)) + '  ' + (i === trail.length - 1 ? x => x : dim)(fit(doingText(s.doing), w - 12))))
    } else {
      if (lane.passed === false) body.push(...plain(lane.checked || '', true).split('\n').filter(l => l.trim()).slice(-Math.max(3, Math.floor(left / 2))).map(l => red('  │ ') + fit(l, w - 5)), '')
      if (lane.answer) body.push(...rich(plain(lane.answer, true).trim(), { cols: w - 4 }).flatMap(l => flow(l.text, w - 4, l.hang)).map(l => '  ' + l))
      if (body[0] === '') body.shift()
    }
    if (body.length) out.push('', ...body.slice(0, left - 1), ...(body.length > left - 1 ? [dim('  …')] : []))
  }
  return { lines: out.slice(0, rows - foot.length), foot }
}
const padEnd = (s, wide) => s + ' '.repeat(Math.max(0, wide - width(s)))
const key = (k, what) => lagoon(k) + ' ' + dim(what)
function footOf(race, view, w) {
  const lane = race.lanes[view.at], over = OVER.includes(lane.state), has = !!lane.files?.length
  const first = view.note ? [view.ask ? sand('? ') + view.note.text : view.note.bad ? red('! ') + view.note.text : green('✓ ') + view.note.text] : []
  const keys = view.ask ? [key('Y', t('yes')), key('Esc', t('no'))]
    : [race.lanes.length > 1 && key('↑↓', t('choose')), has && key('Enter', t('look at its changes')), !race.taken && over && has && key('A', t('take it')), race.taken && key('U', t('take it back')),
      over && lane.key && !race.taken && !race.cleared && !race.dropped && key('G', t('go on with it')), !over && key('S', t('stop it')), !race.taken && !race.dropped && key('X', t('drop the race')), key('Esc', under(race) ? t('leave, they go on') : t('leave'))].filter(Boolean)
  // where there is no room for all, the way out stays
  const way = keys.pop()
  let row = ''
  for (const k of keys) if (width(row) + width(k) + width(way) + 6 <= w) row += (row ? dim(' · ') : '') + k
  row = fit(row + (row ? dim(' · ') : '') + way, w)
  return [...first.flatMap(l => flow(l, w, 2)).slice(0, 3), dim('─'.repeat(w)), row]
}

/** A patch as rows to read, and where each file begins. */
export function patchRows(patch, w) {
  const rows = [], files = []
  for (const l of patch.split('\n')) {
    const f = /^diff --git a\/(.*) b\/(.*)$/.exec(l)
    if (f) { if (rows.length) rows.push(''); files.push(rows.length); rows.push(lagoon('▌') + bold(fit(plain(f[2]), w - 2))); continue }
    if (/^(?:index |--- |\+\+\+ |old mode|new mode|similarity)/.test(l) || !files.length) continue
    if (/^(?:new|deleted) file/.test(l)) { rows.push(dim('  ' + (l[0] === 'n' ? t('new file') : t('deleted')))); continue }
    if (/^(?:GIT binary patch|Binary files)/.test(l)) { rows.push(dim('  ' + t('not text'))); continue }
    const at = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l)
    if (at) { rows.push(dim(fit(`  ${at[1]} ${plain(at[2])}`, w))); continue }
    const text = fit(plain(l.slice(1).replace(/\t/g, '  ')), w - 2)
    rows.push(l[0] === '+' ? green('+ ' + text) : l[0] === '-' ? red('- ' + text) : dim('  ') + text)
  }
  while (rows.at(-1) === '') rows.pop()
  return { rows, files }
}

/** Watches a race until its reader leaves; what is left to say then is returned. */
export async function watch(id, { input = process.stdin, output = process.stdout, open = launch } = {}) {
  useLang(preferred())
  const view = { at: 0, sea: { tick: 0, at: new Map() }, note: null, ask: null, page: null }, keys = keyReader()
  let race = look(id), was = [], busy = false, over = false, finish
  const done = () => { over = true; finish() }
  const cols = () => output.columns || 80, high = () => output.rows || 24
  const chosen = () => race.lanes[view.at]
  const say = (text, bad = false) => { view.note = { text, bad } }
  function page() {
    const lane = chosen(), w = cols() - 1
    if (!view.page || view.page.n !== lane.n || view.page.w !== w) view.page = { n: lane.n, w, top: 0, ...patchRows(patchOf(id, lane.n), w) }
    const p = view.page, room = high() - 4, last = Math.max(0, p.rows.length - room)
    p.top = Math.max(0, Math.min(p.top, last)); p.room = room
    const head = between(bold(runner(race, lane)) + '  ' + counted(lane.files), dim(last ? `${Math.round(100 * p.top / last)}%` : ''), w)
    const rows = p.rows.length ? p.rows.slice(p.top, p.top + room) : [dim(t('It changed nothing.'))]
    const foot = [race.lanes.length > 1 && key('Tab', t('the other’s changes')), p.files.length > 1 && key('N P', t('next, previous file')), !race.taken && OVER.includes(lane.state) && key('A', t('take it')), key('Esc', t('back'))].filter(Boolean).join(dim(' · '))
    return [head, dim('─'.repeat(w)), ...rows, ...Array(Math.max(0, room - rows.length)).fill(''), dim('─'.repeat(w)), fit(foot, w)]
  }
  function draw() {
    if (busy || over) return
    let rows
    if (view.page) rows = page()
    else {
      const { lines, foot } = raceLines(race, view, cols(), high())
      rows = [...lines, ...Array(Math.max(0, high() - lines.length - foot.length)).fill(''), ...foot]
    }
    const text = rows.map((r, i) => (r === was[i] ? '' : `\x1b[${i + 1};1H\x1b[2K${r}`)).join('')
    if (text) output.write('\x1b[?2026h\x1b[?7l' + text + '\x1b[?7h\x1b[?2026l')
    was = rows
  }
  /** The water moves while somebody runs; each fish goes on to where its agent has come. */
  function step() {
    const wide = Math.min(cols() - 1, 120) - 5
    let moving = under(race)
    for (const l of race.lanes) {
      const to = 6 + farAlong(l) * (wide - 6), at = view.sea.at.get(String(l.n)) ?? 6, next = Math.abs(to - at) < 0.3 ? to : at + (to - at) * 0.12
      if (next !== at) moving = true
      view.sea.at.set(String(l.n), next)
    }
    if (moving) { view.sea.tick++; draw() }
  }
  let across = Math.min(cols() - 1, 120) - 5
  const again = () => {
    const wide = Math.min(cols() - 1, 120) - 5
    for (const [n, at] of view.sea.at) view.sea.at.set(n, Math.max(6, at * wide / across)) // each stays as far along as it was
    across = wide
    was = []; output.write('\x1b[2J'); draw()
  }
  const enter = () => { input.setRawMode?.(true); input.setEncoding('utf8'); input.resume(); output.write('\x1b[?1049h\x1b[?25l\x1b[?2004h'); was = [] }
  const leave = () => { output.write('\x1b[?2004l\x1b[?25h\x1b[?1049l'); input.setRawMode?.(false); input.pause() }
  async function doing(fn) {
    busy = true
    try { await fn() } catch (e) { say(e instanceof Fail ? refusal(e.message) : plain(e.message), true) } finally { busy = false; race = look(id) || race; view.page = null; draw() }
  }
  const taking = () => {
    const lane = chosen()
    if (race.taken || !OVER.includes(lane.state)) return
    if (race.lanes.some(l => !OVER.includes(l.state)) && view.ask !== 'take') { view.ask = 'take'; view.page = null; return say(t('Take it? The others are still at work and will be stopped.')) }
    view.ask = null
    return doing(async () => { const l = await take(id, lane.n); say(t('{runner}’s changes are in your folder, not committed: {files}. U takes them back.', { runner: runner(race, l), files: t(l.files.length === 1 ? '1 file' : '{n} files', { n: l.files.length }) })) })
  }
  const dropping = () => {
    if (race.taken || race.dropped) return
    if (view.ask !== 'drop') { view.ask = 'drop'; return say(under(race) ? t('Drop this race? Who still runs is stopped, and the copies go.') : t('Drop this race? The copies go; what each changed is kept for a week.')) }
    view.ask = null
    return doing(async () => { await drop(id); over = true; finish() })
  }
  async function onKey(k) {
    const text = k.name === 'text' ? k.text.toLowerCase() : ''
    if (k.pasted) return
    if (k.name === 'interrupt' || k.name === 'eof') return done()
    if (view.ask) {
      const what = view.ask
      if (text === 'y') return what === 'take' ? await taking() : await dropping()
      view.ask = null; view.note = null
      return
    }
    if (view.page) {
      const p = view.page, by = { up: -1, down: 1, wheelUp: -3, wheelDown: 3, pageUp: 1 - p.room, pageDown: p.room - 1, home: -Infinity, end: Infinity }[k.name] ?? (text === ' ' ? p.room - 1 : undefined)
      if (by !== undefined) p.top = Math.max(0, Math.min(p.rows.length, p.top + by))
      else if (k.name === 'escape' || text === 'q') view.page = null
      else if (k.name === 'tab') { view.at = (view.at + 1) % race.lanes.length; page() }
      else if (text === 'n') p.top = p.files.find(f => f > p.top) ?? p.top
      else if (text === 'p') p.top = p.files.findLast(f => f < p.top) ?? 0
      else if (text === 'a') await taking()
      return
    }
    view.note = null
    if (k.name === 'up' || k.name === 'down' || k.name === 'tab') view.at = (view.at + (k.name === 'up' ? race.lanes.length - 1 : 1)) % race.lanes.length
    else if (/^[1-4]$/.test(text) && race.lanes[text - 1]) view.at = text - 1
    else if (k.name === 'enter') { if (chosen().files?.length) page() }
    else if (text === 'a') await taking()
    else if (text === 'u' && race.taken) await doing(() => { giveBack(id); say(t('Taken back: your folder is as it was before.')) })
    else if (text === 'x') await dropping()
    else if (text === 's' && !OVER.includes(chosen().state)) halt(id, chosen().n)
    else if (text === 'g' && OVER.includes(chosen().state) && chosen().key && !race.taken && !race.cleared && !race.dropped) await doing(() => {
      const lane = chosen()
      input.off('data', onData); leave()
      const r = open(resumeCommand(lane), copyOf(id, lane.n))
      enter(); input.on('data', onData)
      if (r?.error) throw new Fail('unavailable', r.error.message)
      renew(id, lane.n)
    })
    else if (k.name === 'escape' || text === 'q') return done()
  }
  let line = Promise.resolve()
  const onData = chunk => { for (const k of keys(String(chunk))) line = line.then(() => (over ? null : onKey(k))).then(draw) }
  enter()
  input.on('data', onData); output.on('resize', again)
  const reads = setInterval(() => { if (!busy) { const now = look(id); if (now) { race = now; if (!under(race)) draw() } } }, 500), swims = setInterval(step, 90)
  draw()
  await new Promise(r => { finish = r })
  clearInterval(reads); clearInterval(swims)
  input.off('data', onData); output.off('resize', again)
  leave()
  return look(id)
}

// ---- the command ------------------------------------------------------------------------------------------------------
const USE = 'race [claude] [codex*2] "<task> [&& <check>]" | race [id] | race take <id> <n> | race undo <id> | race stop <id> | race status [id]  [--json]'
const told = race => [`${race.id}  ${plain(race.task.split('\n')[0]).slice(0, 80)}`, ...race.lanes.map(l => `  ${l.n} ${runner(race, l)}: ${l.state}${l.passed === undefined ? '' : l.passed ? ', the check passes' : ', the check fails'}${l.files?.length ? ` · ${l.files.length} files +${sumOf(l.files)[0]} -${sumOf(l.files)[1]}` : ''}${race.taken === l.n ? ' · taken' : ''}`)].join('\n')
/** What the shell says once its reader is back from a race. */
export function raceLeft(race) {
  if (!race) return ''
  const lane = race.lanes.find(l => l.n === race.taken)
  return lane ? t('Took {runner}’s changes: {files}, not committed. /race shows the race again.', { runner: runner(race, lane), files: t(lane.files.length === 1 ? '1 file' : '{n} files', { n: lane.files.length }) })
    : under(race) ? t('The race goes on without you: /race shows it.') : race.dropped ? '' : t('Nothing taken yet: /race shows the results.')
}
export async function race(args) {
  const json = args.includes('--json'), [word, id, n] = args.filter(a => a !== '--json'), here = rootOf(process.cwd())
  const known = x => { const r = look(x); if (!r) throw new Fail('not-found', 'No such race.', { hint: 'shoal race status lists them.' }); return r }
  if (word === 'status') { const all = id ? [known(id)] : races(here); return print(json, id ? all[0] : all, all.length ? all.map(told).join('\n\n') : 'No race in this project yet.') }
  if (word === 'take') { const l = await take(known(id).id, Number(n)); return print(json, { id, taken: l.n, files: l.files }, `Its changes are in your folder, not committed. \`shoal race undo ${id}\` takes them back.`) }
  if (word === 'undo') { giveBack(known(id).id); return print(json, { id, taken: null }, 'Taken back.') }
  if (word === 'stop') { await drop(known(id).id); return print(json, { id, dropped: true }, `Stopped. What each had changed is kept for a week under ${id}.`) }
  if (['help', '--help', '-h'].includes(word)) throw new Fail('invalid', 'usage: shoal ' + USE)
  let now = args.length === 1 && word !== '--json' ? look(word) : null
  if (!word) { now = races(here).find(r => !r.dropped); if (!now) throw new Fail('invalid', 'usage: shoal ' + USE) }
  now ||= start({ ...parseRace(args.filter(a => a !== '--json').join(' ')), cwd: process.cwd() })
  if (json || !process.stdin.isTTY || !process.stdout.isTTY) return print(json, now, told(look(now.id)) + `\n\nshoal race status ${now.id}`)
  const left = raceLeft(await watch(now.id))
  if (left) console.log(left.replace(/\/race/g, 'shoal race'))
  return 0
}
