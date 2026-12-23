// The person at this terminal, signed in as themselves for the interactive `shoal`: what they say there is theirs, under
// their own name, never an agent's. They sign in the way the desktop app does (the site's src/desktop-signin.ts): this
// command shows a code, they approve it in a browser where they are signed in, and it takes a session of its own for
// thirty days, listed with the app's under Settings → Account, where they end it.
//
// The session is kept apart from the agents' keys, in a file only its person reads (~/.shoal/person.<host>.json), and
// two things read it: shell.js, and the way to the person's other computers (relay.js, dispatch.js), which only a person
// has. An agent that gives work there does so on its person's word: its client asks them before it runs `shoal dispatch`.
import { join } from 'node:path'
import { DIR, Exit, VERSION, deviceName as calledHere, gone, readJson, site, slug, write } from './home.js'
import { preferred, t, useLang } from './lang.js'
import { flow } from './rich.js'
import { width } from './term.js'
import { SiteError, actAs, acting, call } from './site.js'

export const personFile = () => join(DIR, `person.${slug()}.json`)
/** The person signed in here, {login, session, cookie, expires_at}, while their session lasts. */
export function person() {
  const p = readJson(personFile())
  return p?.session && p.login && Date.parse(p.expires_at) > Date.now() + 60_000 ? p : null
}
export const forget = () => { gone(personFile()); gone(join(DIR, `home.${slug()}.json`)) } // and what the first screen kept of theirs
/** Ends the session here and on the site, where that can be told. */
export async function signOut() {
  const p = person()
  if (p) try { await asPerson(p, () => call('POST', '/api/desktop/sign-out', { body: {} })) } catch {}
  forget()
}
/** What `ask` asks the site, as this person. */
export async function asPerson(p, ask) {
  const had = acting()
  actAs(p)
  try { return await ask() } finally { if (!had) actAs(null) }
}
const deviceName = () => (String(calledHere()).toLowerCase().replace(/\.local$/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 39) || 'computer')

/** Ask the site for a sign-in: {user_code, verification_uri, device_code, interval, expires_in}. */
export const askToSignIn = async () => (await call('POST', '/api/desktop/connect', { body: { device: deviceName(), app: `Shoal CLI ${VERSION}` } })).data

/** The person signs in at this terminal, in their browser. Null where the site has no such sign-in (an older one). `more`
 * is what else their yes does here, said before they give it. */
export async function signInHere({ browser = true, more = [] } = {}) {
  let ask
  try { ask = await askToSignIn() } catch (e) { if (e.status === 404) return null; throw e }
  useLang(preferred())
  const dim = s => `\x1b[2m${s}\x1b[0m`, bold = s => `\x1b[1m${s}\x1b[0m`
  const cols = Math.min(process.stdout.columns || 80, 100) - 1, say = (s, hang) => { for (const row of flow(s, cols, hang)) console.log(row) }
  console.log('')
  say(`  ${t('Sign in to Shoal in your browser, with the account all your computers use:')}`, 2)
  console.log(`\n    ${bold(ask.verification_uri)}   ${t('code')} ${bold(ask.user_code)}\n`)
  // what approving does here, a line each: [what, the flag that leaves it out]
  for (const l of more) {
    const [what, flag] = [l].flat(), skip = flag ? t('skip: {flag}', { flag }) : '', fits = width(what) + width(skip) + 6 <= cols
    say(`  · ${what}${skip && fits ? '  ' + dim(skip) : ''}`, 4)
    if (skip && !fits) say('    ' + dim(skip), 4)
  }
  if (more.length) console.log('')
  say(`  ${dim(t('Approve only the code shown here. Waiting… Ctrl+C stops'))}`, 2)
  if (browser) (await import('./login.js')).openUrl(ask.verification_uri)
  const who = await waitForApproval(ask)
  if (!who) throw new Exit(t('The request lapsed or was declined. Run `shoal` again.'))
  console.log(`  \x1b[32m✓\x1b[0m ${t('Signed in as @{login}. It lasts thirty days; Settings → Account on the site ends it.', { login: who.login })}\n`)
  return who
}

/** Wait for the person to approve it in their browser; null when the request lapsed or they declined. */
export async function waitForApproval(ask, { sleep = ms => new Promise(r => setTimeout(r, ms)), until = Date.now() + ask.expires_in * 1000 } = {}) {
  while (Date.now() < until) {
    await sleep(Math.max(1, Number(ask.interval) || 3) * 1000)
    let got
    try { got = (await call('POST', '/api/desktop/connect/token', { body: { device_code: ask.device_code } })).data } catch (e) {
      if (e instanceof SiteError && [403, 404, 410].includes(e.status)) return null
      continue // the network blinked: ask again
    }
    if (got.state !== 'approved') continue
    const p = { login: got.login, session: got.session, cookie: got.cookie || 'ss_session', expires_at: got.expires_at, site: site() }
    write(personFile(), JSON.stringify(p, null, 2) + '\n', 0o600)
    return p
  }
  return null
}
