// What was said in a person's earlier sessions, on every computer of theirs: found by words, then asked. A session that
// ended weeks ago still knows why something was done; this is how another one hears of it without being told again.
//
// Each computer looks through its own logs and sends back which sessions hold the words and the two lines that hold most
// of them. Nothing is indexed, kept or sent to the site: the site carries the answer encrypted, as it does a terminal
// (remote.js), and only between computers of the same person that let each other in.
//
// Asking one (`consult`) is dispatch.js's work with `ask`: a copy of the session answers and is thrown away.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DIR, ENTRY, keep, readJson } from './home.js'
import { computer, inventory, offline, routeFile, sessionRef } from './inventory.js'
import { Fail, done } from './out.js'
import { ago, clientName } from './people.js'
import { connectTo, pump } from './remote.js'
import { visibleMessage } from './session-dialog.js'
import { plain } from './term.js'

const MOST = 12, LONGEST = 15_000, ID = /^[a-f0-9]{64}$/
const wordsOf = text => [...new Set(String(text).normalize('NFKC').toLowerCase().split(/[\s"“”'‘’`,，。]+/).filter(Boolean))].slice(0, 8)
const NEWLINE = 10, TOOL = Buffer.from('"tool_use_id"'), SAID = { codex: Buffer.from('"message"'), 'claude-code': Buffer.from('"message"') }

/** The part of a line round the first of the words in it. */
export function snippet(text, words, size = 220) {
  const one = text.replace(/\s+/g, ' ').trim(), low = one.toLowerCase()
  const at = Math.min(...words.map(w => low.indexOf(w)).filter(n => n >= 0), one.length)
  const from = Math.max(0, Math.min(at - Math.floor(size / 3), one.length - size))
  return (from ? '…' : '') + one.slice(from, from + size) + (from + size < one.length ? '…' : '')
}

/** The lines of one log that hold any of the words: which words it holds in all, and the two lines with most of them. */
function look(row, words) {
  let bytes
  try { bytes = readFileSync(row.log) } catch { return null } // gone since, or longer than Node reads at once
  const named = `${row.title} ${row.project} ${row.branch}`.toLowerCase(), had = new Set(words.filter(w => named.includes(w)))
  let best = []
  for (let i = 0, n; i < bytes.length; i = n + 1) {
    n = bytes.indexOf(NEWLINE, i)
    if (n < 0) n = bytes.length
    const line = bytes.subarray(i, n)
    // what a tool returned is not what anyone said, and a line this long is a picture or a file
    if (line.length > 400_000 || !line.includes(SAID[row.kind]) || line.includes(TOOL)) continue
    const raw = line.toString(), low = raw.toLowerCase()
    if (!words.some(w => low.includes(w))) continue
    let record
    try { record = JSON.parse(raw) } catch { continue }
    const m = visibleMessage(record)
    if (!m || m.text.startsWith('[external_agent_tool')) continue // a tool's part of a session brought over from another client
    const text = m.text.normalize('NFKC').toLowerCase(), held = words.filter(w => text.includes(w))
    if (!held.length) continue
    for (const w of held) had.add(w)
    const at = Date.parse(record.timestamp)
    best = [...best, { role: m.role, text: m.text, n: held.length, at: Number.isFinite(at) ? at : row.at }].sort((a, b) => b.n - a.n || b.at - a.at).slice(0, 2)
  }
  return had.size ? { n: had.size, most: best[0]?.n || 0, lines: best } : null
}

/** This computer's sessions that hold the words, those with most of them first; `partly` where time ran out. */
export function search(text, skip = null, now = Date.now()) {
  const words = wordsOf(text), rows = inventory([], now).filter(r => r.log && !r.subagent && r.key !== skip && ID.test(sessionRef(r) || '')).sort((a, b) => b.at - a.at)
  let found = [], partly = false
  if (words.length) for (const row of rows) {
    if (Date.now() - now > LONGEST) { partly = true; break }
    const got = look(row, words)
    if (got) found.push({ ref: sessionRef(row), kind: row.kind, project: row.project, title: row.title, branch: row.branch, at: row.at, archived: row.archived, ...got })
  }
  const top = Math.max(0, ...found.map(f => f.n))
  found = found.filter(f => f.n === top).sort((a, b) => b.most - a.most || b.at - a.at)
  return { words, held: top, more: Math.max(0, found.length - MOST), partly, hits: found.slice(0, MOST).map(({ lines, n, most, ...f }) => ({ ...f, most, lines: lines.map(l => ({ role: l.role, at: l.at, text: snippet(l.text, words) })) })) }
}
/** The same in a process of its own: it reads a gigabyte, and whoever asks is talking to other computers meanwhile. */
function here(text, skip) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [ENTRY, 'recall', '--search'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }), out = []
    p.stdout.on('data', b => out.push(b)); p.stdin.on('error', () => {})
    p.once('error', reject)
    p.once('close', () => { try { resolve(JSON.parse(Buffer.concat(out).toString())) } catch { reject(new Error('This computer’s sessions could not be read.')) } })
    p.stdin.end(JSON.stringify({ text, skip }))
  })
}

// ---- from one computer to another ------------------------------------------------------------------------------------
/** The computer that is asked: what it finds, a session a message. */
export async function answerFind(wire, text) {
  if (typeof text !== 'string' || !text.trim() || text.length > 400) return wire.send({ error: 20 })
  await pump(wire, async (send, read) => {
    const gone = (async () => { while ((await read()).type !== 'close'); })()
    return Promise.race([gone, (async () => {
      const { hits, ...rest } = await here(text, null)
      for (const hit of hits) await send({ type: 'hit', hit })
      await send({ type: 'end', ...rest })
    })()])
  })
}
const tidyHit = (h, device) => ID.test(h?.ref || '') && ['codex', 'claude-code'].includes(h.kind) ? { ref: h.ref, kind: h.kind, project: plain(String(h.project || '')), title: plain(String(h.title || '')), branch: plain(String(h.branch || '')), at: Number(h.at) || 0,
  most: Number(h.most) || 0, archived: !!h.archived, lines: (Array.isArray(h.lines) ? h.lines : []).slice(0, 2).map(l => ({ role: l.role === 'user' ? 'user' : 'assistant', at: Number(l.at) || 0, text: plain(String(l.text || '')).slice(0, 400) })), device } : null
async function there(d, text) {
  const { wire, hello } = await connectTo({ name: d.device, key: d.key, pub: d.pub })
  try {
    if (hello.error) throw new Error('refused')
    await wire.send({ challenge: hello.challenge, device: hello.device, find: text })
    return await pump(wire, async (send, read) => {
      const hits = []
      for (;;) {
        const m = await read()
        if (m.error) throw new Error('refused')
        if (m.type === 'hit') hits.push(tidyHit(m.hit, d.device))
        if (m.type === 'end') { await send({ type: 'close' }).catch(() => {}); return { held: Number(m.held) || 0, more: Number(m.more) || 0, partly: !!m.partly, hits: hits.filter(Boolean) } }
      }
    })
  } finally { wire.close() }
}

const KEPT = join(DIR, 'terminal', 'recalled.json')
/** What was found last, which may name sessions too old for the lists: [{device, row}] with each computer's own record. */
export const recalled = () => { const l = readJson(KEPT); return Array.isArray(l) ? l.filter(x => ID.test(x?.row?.ref || '')) : [] }

/** Every computer's sessions that hold the words. `devices`: the person's others. `skip`: the session that asks. */
export async function findAll(text, devices, skip = null) {
  const now = Date.now(), asked = devices.filter(d => !offline(d, now) && (d.open || readJson(routeFile(d.device))?.host))
  const limit = new Promise((_, no) => setTimeout(() => no(new Error('late')), 30_000).unref())
  const [own, ...rest] = await Promise.allSettled([here(text, skip), ...asked.map(d => Promise.race([there(d, text), limit]))])
  if (own.status === 'rejected' && !rest.some(r => r.status === 'fulfilled')) throw own.reason
  const got = [own, ...rest].flatMap((r, i) => r.status === 'fulfilled' ? [{ ...r.value, from: i ? asked[i - 1] : null }] : [])
  // one computer's best may hold fewer of the words than another's
  const held = Math.max(0, ...got.map(g => g.held)), full = got.filter(g => g.held === held)
  const hits = full.flatMap(g => g.hits.map(h => ({ ...h, device: g.from ? g.from.device : computer(), here: !g.from, from: g.from }))).sort((a, b) => b.most - a.most || b.at - a.at)
  if (hits.length) try { keep(KEPT, hits.map(({ from, lines, most, here, device, ...row }) => ({ device: from ? { device, key: from.key, pub: from.pub, open: from.open, online: true, synced: now, live: from.live } : { device, here: true }, row }))) } catch {}
  return { words: wordsOf(text), held, hits: hits.map(({ from, ...h }) => h), more: full.reduce((n, g) => n + g.more, 0), partly: got.some(g => g.partly),
    unheard: [...devices.filter(d => !asked.includes(d)).map(d => ({ device: d.device, why: offline(d, now) ? 'away' : 'shut' })), ...rest.flatMap((r, i) => r.status === 'rejected' ? [{ device: asked[i].device, why: 'silent' }] : [])] }
}

const WHY = { away: 'is away', shut: 'lets no other computer in (shoal devices allow, there)', silent: 'did not answer' }
function tell(r, note) {
  const out = []
  if (r.hits.length && r.held < r.words.length) out.push(`No session holds all of these words; these hold ${r.held} of ${r.words.length}.`, '')
  for (const h of r.hits) out.push(`${h.ref.slice(0, 8)}  ${h.device} · ${h.project} · ${h.title || h.branch || 'untitled'} · ${clientName(h.kind)} · ${ago(h.at)}`, ...h.lines.map(l => `    ${l.role === 'user' ? 'person' : 'agent'}: ${l.text}`))
  if (!r.hits.length) out.push(`No earlier session holds “${r.words.join(' ')}”. Fewer or shorter words find more.`)
  else out.push('', `Ask one what it knows: shoal consult ${r.hits[0].ref.slice(0, 8)} "<question>"${r.more ? ` · ${r.more} more hold them: add a word` : ''}`)
  for (const u of r.unheard) out.push(`Not looked through: ${u.device} ${WHY[u.why]}.`)
  if (r.partly) out.push('Time ran out before the oldest sessions.')
  if (note) out.push(note)
  return out.join('\n')
}
export async function recall(args, stdin) {
  if (args[0] === '--search') {
    const { text, skip } = JSON.parse(String(await stdin()))
    return void process.stdout.write(JSON.stringify(search(text, skip)))
  }
  const json = args.includes('--json'), only = args.includes('--here'), text = args.filter(a => !['--json', '--here'].includes(a)).join(' ').trim()
  if (!wordsOf(text).length || text.length > 400) throw new Fail('invalid', 'recall <words> [--here] [--json]')
  const { computers, session } = await import('./dispatch.js')
  let devices = [], note = ''
  if (!only) try { devices = await computers() } catch (e) { note = `Only this computer was looked through: ${e.message}` }
  const r = await findAll(text, devices, session())
  return done(json, { ...r, hits: r.hits.map(h => ({ session: h.ref.slice(0, 8), ...h })), ...(note ? { note } : {}) }, tell(r, note))
}
