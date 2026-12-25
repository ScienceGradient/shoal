// Passing the baton: what one coding agent was in the middle of goes on in the other, `/switch` in the shell or
// `shoal switch` in any terminal. The new session begins with a brief made of what the first one's log holds: what its
// person asked for, in their words, what it said last, and how the folder stands. No model writes it, so it costs
// nothing, takes no time, and works when the first one's plan is used up, which is when it is wanted most. The first
// session is only read.
import { spawnSync } from 'node:child_process'
import { basename } from 'node:path'
import { preferred, t, useLang } from './lang.js'
import { Fail } from './out.js'
import { clientName } from './people.js'
import { launch, projectOf, projectSessions, sessionEvents, startCommand, typed } from './project.js'
import { maskSecrets } from './secrets.js'
import { OFF, gitEnv, sessionLogPath } from './sessions.js'
import { plain } from './term.js'

const MOST_WORDS = 14_000
const cut = (s, n) => (s.length > n ? s.slice(0, n) + ' […]' : s)
export const otherOf = kind => (kind === 'codex' ? 'claude-code' : 'codex')

/** What the one who goes on is told. `events` are the session's, oldest first. */
export function briefOf({ kind, title = '', branch = '', log = '', events = [], status = '' }) {
  const said = events.map(e => ({ kind: e.kind, text: plain(maskSecrets(e.kind === 'user' ? typed(e.text) || '' : e.text || ''), true).trim() })).filter(e => e.text)
  if (title && !said.some(e => e.kind === 'user')) said.unshift({ kind: 'user', text: plain(maskSecrets(title)) }) // its first words, where the log keeps no others
  const asked = said.filter(e => e.kind === 'user'), last = said.findLastIndex(e => e.kind === 'user')
  const since = said.slice(last + 1).map(e => e.text)
  // the first thing asked and the latest ones count most: what falls out, where there is too much, is the middle
  const lines = asked.map((e, i) => `${i + 1}. ${cut(e.text, i === 0 || i >= asked.length - 2 ? 2500 : 500)}`)
  let room = MOST_WORDS - 5000
  const kept = new Set([0])
  room -= lines[0]?.length || 0
  for (let i = lines.length - 1; i > 0 && room - lines[i].length > 0; i--) { kept.add(i); room -= lines[i].length }
  const gone = lines.length - kept.size
  const list = lines.flatMap((l, i) => (kept.has(i) ? [l] : i === 1 ? [`(${gone} more in between, in the log)`] : []))
  return [`You take over from ${clientName(kind)}, which was at work in this folder until now${title ? `: "${cut(plain(title), 120)}"` : ''}. Go on where it stopped; your person did not repeat themselves, so what they want is below.`,
    list.length && `What your person asked for, oldest first:\n\n${list.join('\n')}`,
    since.length && `What ${clientName(kind)} said after the last of these:\n\n${cut(since.slice(-3).join('\n\n'), 3500)}`,
    status && `The folder now${branch ? `, on branch ${plain(branch)}` : ''} (changes not committed may be its work: read them before you change anything):\n\n${cut(status, 1200)}`,
    log && `Its whole log, if you need more than this: ${log}`,
    'First say in two or three lines where things stand and what you do next, then go on.'].filter(Boolean).join('\n\n')
}
/** The brief of a session of this computer. */
export function brief(s) {
  const r = spawnSync('git', [...OFF, 'status', '--short'], { cwd: s.cwd, env: gitEnv(), encoding: 'utf8', timeout: 10_000 })
  return briefOf({ ...s, log: s.log || sessionLogPath(s.kind, s.key), events: sessionEvents(s, 40), status: r.status === 0 ? r.stdout.trimEnd() : '' })
}
/** `2 codex`, `codex`, `2` or nothing: which of the sessions, the newest where none is named, and who goes on. */
export function pickBaton(words, sessions) {
  let n = 1, to = null
  for (const w of words) {
    if (/^\d{1,3}$/.test(w)) n = Number(w)
    else if (/^(claude|claude-code|codex)$/i.test(w)) to = /codex/i.test(w) ? 'codex' : 'claude-code'
    else return null
  }
  // the client named takes over from the newest session of another one
  const s = words.some(w => /^\d/.test(w)) ? sessions[n - 1] : sessions.find(x => !to || x.kind !== to) || sessions[0]
  return s ? { from: s, to: to || otherOf(s.kind) } : null
}
export const batonCommand = (from, to) => startCommand(to === 'codex' ? 'codex' : 'claude', brief(from))

/** `shoal switch [number] [claude|codex]`, in the project's folder. */
export async function baton(args) {
  useLang(preferred())
  const show = args.includes('--show'), words = args.filter(a => a !== '--show')
  const sessions = projectSessions(projectOf())
  if (!sessions.length) throw new Fail('not-found', `No Codex or Claude Code session of the last days in ${basename(process.cwd())}.`)
  const got = pickBaton(words, sessions)
  if (!got) throw new Fail('invalid', 'usage: shoal switch [number] [claude|codex] [--show]')
  if (show) { console.log(brief(got.from)); return 0 }
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Fail('invalid', 'This opens the other client in a terminal; --show prints what it would be told.')
  console.log(t('{to} goes on from {from}: {title}', { to: clientName(got.to), from: clientName(got.from.kind), title: plain(got.from.title) || t('Untitled session') }))
  const r = launch(batonCommand(got.from, got.to), got.from.cwd)
  if (r.error) throw new Fail('unavailable', r.error.code === 'ENOENT' ? `${clientName(got.to)} is not on this computer.` : r.error.message)
  return r.status || 0
}
