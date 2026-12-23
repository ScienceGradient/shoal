// What is left of the plans of the clients on this computer, read where each client keeps it, so that the first screen
// says it with no session reporting and no team space: Codex's off the end of its newest logs, Claude Code's off the
// figure it cached for its own display, else from its own /usage command (which makes no model call, runs in safe mode
// and keeps no session). Nothing of it leaves the computer from here.
import { spawn } from 'node:child_process'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/** When a window resets, in ms, whatever it was given as (an ISO time, epoch seconds, epoch ms); null where it has none. */
export function resetsAt(w) {
  const v = w?.resets_at
  if (v == null || v === '') return null
  const n = typeof v === 'number' ? v : /^\d+(?:\.\d+)?$/.test(String(v)) ? Number(v) : Date.parse(v)
  return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : null
}
/** The windows of a plan that still run: one whose time to reset has passed says nothing of now. */
export const runningWindows = (windows, now = Date.now()) => (Array.isArray(windows) ? windows : []).filter(w => {
  const at = resetsAt(w)
  return typeof w?.used === 'number' && (at === null || at > now)
})
/** What is left of a plan, 0 to 100, by the window with least left; null where no window says. */
export function leftOf(windows, now = Date.now()) {
  const run = runningWindows(windows, now)
  return run.length ? Math.max(0, Math.min(100, 100 - Math.max(...run.map(w => w.used)))) : null
}

const FRESH = 10 * 60_000
const claudeWindows = limits => (Array.isArray(limits) ? limits : []).filter(x => typeof x?.percent === 'number').slice(0, 4)
  .map(x => ({ name: { session: '5h', weekly_all: 'week' }[x.kind] || 'week', used: x.percent, resets_at: x.resets_at }))

async function claudeAsks() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')))
  return await new Promise(done => {
    let text = '', child
    try { child = spawn('claude', ['-p', '/usage', '--safe-mode', '--no-session-persistence', '--output-format', 'stream-json', '--verbose'], { env: { ...env, SHOAL_INNER: '1' }, cwd: tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }) } catch { return done(null) }
    const late = setTimeout(() => child.kill(), 30_000)
    child.stdout.on('data', d => { if (text.length < 4_000_000) text += d })
    child.on('error', () => { clearTimeout(late); done(null) })
    child.on('close', () => {
      clearTimeout(late)
      for (const line of text.split('\n')) { try { const o = JSON.parse(line); if (o.usage_report) return done(o.usage_report.rate_limits?.limits || null) } catch {} }
      done(null)
    })
  })
}

async function claudeHere(now, ask) {
  let own
  try { own = JSON.parse(await readFile(join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), 'utf8')) } catch {}
  if (!own || typeof own !== 'object') return [] // Claude Code was never used here
  const cached = own.cachedUsageUtilization, age = Math.abs(now - cached?.fetchedAtMs)
  if (age <= FRESH && cached.utilization?.limits?.length) return claudeWindows(cached.utilization.limits)
  // asked only where someone is signed in to it, and never from inside a client this CLI started
  const asked = ask && own.oauthAccount && !process.env.SHOAL_INNER ? await claudeAsks() : null
  // an older figure is still better than none while its windows run, and it is all there is where the command is not
  return claudeWindows(asked || (age <= 24 * 3_600_000 ? cached?.utilization?.limits : null))
}

async function codexHere(now) {
  const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions')
  const last = async dir => (await readdir(dir).catch(() => [])).sort().reverse()
  const logs = []
  // the newest days first: the plan is the same in every log, the newest that names it says it latest (a subagent's names none)
  scan: for (const y of await last(root)) for (const m of await last(join(root, y))) for (const d of await last(join(root, y, m))) {
    for (const f of await last(join(root, y, m, d))) if (/^rollout-.*\.jsonl$/.test(f)) logs.push(join(root, y, m, d, f))
    if (logs.length >= 40) break scan
  }
  const aged = (await Promise.all(logs.slice(0, 60).map(async p => ({ p, at: (await stat(p).catch(() => null))?.mtimeMs || 0 })))).sort((a, b) => b.at - a.at)
  for (const { p } of aged.slice(0, 24)) {
    let file
    try {
      file = await open(p, 'r')
      const size = (await file.stat()).size, long = Math.min(size, 256 * 1024), buf = Buffer.alloc(long)
      await file.read(buf, 0, long, size - long)
      const line = buf.toString('utf8').split('\n').filter(l => l.includes('"rate_limits":{')).at(-1)
      const rl = line && JSON.parse(line).payload?.rate_limits
      const name = m => (m === 300 ? '5h' : m === 10080 ? 'week' : m % 60 === 0 ? `${m / 60}h` : `${m}m`)
      const windows = rl && [rl.primary, rl.secondary].filter(w => w && typeof w.used_percent === 'number').map(w => ({ name: name(w.window_minutes), used: w.used_percent, resets_at: w.resets_at }))
      if (windows?.length) return windows
    } catch {} finally { await file?.close().catch(() => {}) }
  }
  return []
}

/** {client: windows} for the clients of this computer that say what is used of their plan. `ask`: Claude Code may be
 * asked where its own figure is old. */
export async function plansHere(now = Date.now(), ask = true) {
  const [claude, codex] = await Promise.all([claudeHere(now, ask).catch(() => []), codexHere(now).catch(() => [])])
  return { ...(runningWindows(claude, now).length ? { 'claude-code': claude } : {}), ...(runningWindows(codex, now).length ? { codex } : {}) }
}
