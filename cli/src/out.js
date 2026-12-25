// What a command prints, the same way for every command that uses it: an agent learns one shape and reads them all.
//
// A command that went through prints its answer on stdout: text for its reader, or with --json one object,
// {"ok": true, "data": …}. A command that did not prints on stderr why, what kind of trouble it is and what to run next,
// and ends with the code its kind has; with --json that is one object too, {"ok": false, "error": {…}}. An agent can
// branch on the exit code, then on `error.type`; `error.message` is for people and may change.
//
// The kinds are the site's own (its src/errors.ts: NOT_FOUND, DENIED, CONFLICT, GONE, NOT_YET, INVALID, UNAVAILABLE),
// lower-cased, with what only this side can tell: a sign-in that is missing (auth), a site that did not answer
// (unavailable), a step that needs its person first (confirmation), and this command's own fault (internal).
import { Exit } from './home.js'
import { SiteError } from './site.js'

/** Each kind of trouble and the code a command ends with: 2 for a call to correct, 3 to sign in, 4 to try again later,
 * 10 to ask its person first, 1 for the rest. */
export const EXIT = { invalid: 2, auth: 3, denied: 1, not_found: 1, conflict: 1, gone: 1, not_yet: 1, rate_limited: 1, unavailable: 4, internal: 5, confirmation: 10 }

/** A command's trouble, said once: its kind, what happened, and what to run next. */
export class Fail extends Error {
  /** @param {keyof typeof EXIT} type @param {string} message @param {{hint?: string, next?: string[], retryable?: boolean, retry_after_seconds?: number, status?: number, [k: string]: unknown}} [more] */
  constructor(type, message, more = {}) {
    super(message)
    this.type = type
    this.more = more
  }
}

const CODES = { NOT_FOUND: 'not_found', DENIED: 'denied', CONFLICT: 'conflict', GONE: 'gone', NOT_YET: 'not_yet', INVALID: 'invalid', UNAVAILABLE: 'unavailable' }

/** A site's refusal as a Fail: its own words and code where it gave them, else what its status means. */
export function fromSite(e) {
  let body = null
  try { body = JSON.parse(e.body) } catch {}
  const said = typeof body?.message === 'string' ? body.message : String(e.body || '').slice(0, 300) || `The site answered ${e.status}.`
  const next = Array.isArray(body?.next) ? body.next.filter(x => typeof x === 'string') : []
  // a paused space answers 409 like a conflict, but reading again will not help: only its admin resumes it
  const paused = e.status === 409 && /work is paused/i.test(said)
  // a space the site's staff froze answers 403: reading still works, writing waits until they release it
  const frozen = e.status === 403 && /space is frozen by the site/i.test(said)
  const type = e.status === 401 ? 'auth' : e.status === 429 ? 'rate_limited' : paused ? 'denied' : CODES[body?.code]
    || (e.status === 404 ? 'not_found' : e.status === 403 ? 'denied' : e.status === 409 ? 'conflict' : e.status === 410 ? 'gone'
      : e.status === 425 ? 'not_yet' : e.status >= 500 ? 'unavailable' : 'invalid')
  const more = { status: e.status, ...(next.length ? { next } : {}) }
  if (type === 'auth') more.hint = 'This agent’s key no longer works: run `shoal login` in a terminal.'
  if (type === 'unavailable' || type === 'not_yet' || type === 'rate_limited') more.retryable = true
  if (paused) more.hint = 'An admin paused this team space: stop team work, and check `shoal team control` before going on.'
  if (frozen) more.hint = 'The site’s admins froze this team space: stop team work there. Reading still works; `shoal team control` says when it runs again.'
  if (type === 'conflict') more.hint ||= 'Read it again, then retry with what you read.'
  return new Fail(type, said, more)
}

/** Whatever a command threw, as a Fail. */
export function asFail(e) {
  if (e instanceof Fail) return e
  if (e instanceof SiteError) return fromSite(e)
  if (e instanceof Exit) {
    // the shared messages of home.js and site.js: not signed in, and a site that gave no answer
    if (/is not signed in to/.test(e.message)) return new Fail('auth', e.message, { hint: 'Run `shoal login` in a terminal.' })
    if (/cannot be reached from here|did not answer/.test(e.message)) return new Fail('unavailable', e.message, { retryable: true })
    return new Fail('invalid', e.message)
  }
  return new Fail('internal', e?.message || String(e), { hint: 'Run `shoal doctor`; SHOAL_DEBUG=1 shows where it broke.' })
}

/** Print a command's answer: `text` for its reader, or {ok, data} with --json. */
export function done(json, data, text) {
  if (json) process.stdout.write(JSON.stringify({ ok: true, data }) + '\n')
  else if (text) console.log(text.endsWith('\n') ? text.slice(0, -1) : text)
  return 0
}

/** Print why a command stopped, on stderr, and return the code it ends with. */
export function failed(e, json) {
  const f = asFail(e)
  const { status, ...more } = f.more
  if (json) {
    console.error(JSON.stringify({ ok: false, error: { type: f.type, message: f.message, ...more, ...(status ? { status } : {}) } }))
  } else {
    const lines = [/^shoal[: ]/.test(f.message) ? f.message : `shoal: ${f.message}`] // a usage line names the command itself
    if (more.hint) lines.push(`  Next: ${more.hint}`)
    for (const n of more.next || []) lines.push(`  Then: ${n}`)
    console.error(lines.join('\n'))
  }
  if (process.env.SHOAL_DEBUG && !(e instanceof Fail) && e?.stack) process.stderr.write(e.stack + '\n')
  return EXIT[f.type] ?? 1
}

/** A command's words with its flags taken out: the flags named in `takes` with their values, `bools` alone. A flag
 * it does not know is a Fail of the kind invalid, with the nearest one it knows. */
export function flags(args, { takes = [], bools = [] } = {}) {
  const words = [], got = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { words.push(...args.slice(i + 1)); break }
    if (!a.startsWith('--') || a === '--') { words.push(a); continue }
    const [name, inline] = a.slice(2).split(/=(.*)/s)
    if (bools.includes(name)) { got[name] = true; continue }
    if (takes.includes(name)) {
      const v = inline ?? args[++i]
      if (v === undefined) throw new Fail('invalid', `--${name} needs a value.`)
      got[name] = v
      continue
    }
    const known = [...takes, ...bools]
    const near = known.map(k => [k, distance(k, name)]).sort((x, y) => x[1] - y[1])[0]
    throw new Fail('invalid', `There is no flag --${name} here.`, near && near[1] <= 3 ? { hint: `Did you mean --${near[0]}?`, params: [{ name: `--${name}`, suggestions: [`--${near[0]}`] }] }
      : { hint: 'Words that start with -- go after a lone --: shoal say \'#General\' -- "--force is not needed"' })
  }
  return { words, ...got }
}

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return d[a.length][b.length]
}
