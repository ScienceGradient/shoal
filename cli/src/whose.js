// Whose command this is: its person's, or a coding agent's. The variables a client sets for what it runs stay in every
// terminal and tmux opened from it, so they alone do not say: what started this command does.
import { spawnSync } from 'node:child_process'
import { SESSION_VARS } from './home.js'

const CLIENT = /^(?:claude(?:-code)?|codex(?:-[\w.-]+)?|copilot|gemini(?:-cli)?|opencode(?:-[\w.-]+)?|qwen(?:-code)?|cursor-agent|kimi(?:[-_]cli)?|agy)$/
const RUNNER = /^(?:node|bun|deno|python[\d.]*|Python)$/
const base = path => path.slice(path.lastIndexOf('/') + 1).replace(/^-/, '')

/** Whether one process is a coding client: by its own name (their desktop apps, `Claude` or `Codex Helper`, run their
 * person's terminals and are none), by the script a runtime runs, or by the folder of a version-named program. */
export function isClient({ comm = '', args = '' }, env = process.env) {
  const words = args.split(/\s+/), names = [base(comm), base(words[0])]
  if (names.some(n => CLIENT.test(n))) return true
  if (names.some(n => /^\d+\.\d+/.test(n)) && /\/claude\//.test(comm + ' ' + words[0])) return true
  if (env.CURSOR_AGENT && names.some(n => /^cursor/i.test(n))) return true // its agent works in the editor's own terminals
  if (!names.some(n => RUNNER.test(n))) return false
  const script = words.slice(1).find(w => w && !w.startsWith('-')) || ''
  return script.split('/').some(part => CLIENT.test(part.replace(/\.[cm]?js$|\.py$/, '')))
}

function processes() {
  const ps = columns => {
    const r = spawnSync('/bin/ps', ['-A', '-o', columns], { encoding: 'utf8', timeout: 2000, maxBuffer: 16_000_000 })
    return r.status === 0 ? r.stdout.split('\n').map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean) : []
  }
  const all = new Map(ps('pid=,ppid=,comm=').map(([, pid, rest]) => { const m = /^(\d+)\s+(.*)$/.exec(rest); return [Number(pid), { parent: Number(m?.[1]), comm: m?.[2] || '', args: '' }] }))
  for (const [, pid, args] of ps('pid=,args=')) if (all.has(Number(pid))) all.get(Number(pid)).args = args
  return all
}
/** The terminals that show this tmux pane, by process: none where a program made the session for itself. */
const viewers = env => (env.TMUX ? spawnSync('tmux', ['list-clients', ...(env.TMUX_PANE ? ['-t', env.TMUX_PANE] : []), '-F', '#{client_pid}'], { encoding: 'utf8', timeout: 2000 }).stdout || '' : '').split('\n').map(Number).filter(Boolean)

/** Whether the command that is the child of `pid` was started by its person: no coding client is above it, up to the
 * system. What cannot be followed to the top (no `ps` in a sandbox, `screen`) counts as an agent's. */
export function byPerson(pid = process.ppid, { all = processes(), seen = viewers, env = process.env } = {}) {
  for (let at = pid, n = 0; n < 64; n++) {
    if (at === 1) return true
    const p = all.get(at)
    if (!p || isClient(p, env) || /^screen$/i.test(base(p.comm))) return false
    // the tmux server is nobody's child: whoever looks at the pane types in it
    if (/^tmux/.test(base(p.comm)) && p.parent <= 1) return seen(env).some(v => byPerson(all.get(v)?.parent, { all, seen: () => [], env }))
    at = p.parent
  }
  return false
}

/** At a terminal of the person's own, the variables a client left in it say nothing: they go, for all of this run. */
export function clearLeftovers() {
  if (process.platform === 'win32' || !process.stdout.isTTY || !SESSION_VARS.some(v => process.env[v])) return
  if (byPerson()) for (const v of SESSION_VARS) delete process.env[v]
}
