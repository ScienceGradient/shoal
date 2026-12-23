// The line Claude Code keeps under a session (its statusLine setting): which team space, who is here, what is new.
// `shoal statusline` prints it; `shoal statusline on|off` puts it into the person's Claude Code settings or takes it
// out, and leaves a status line of their own alone.
//
// Claude Code runs the command often and drops a run that a newer one overtakes, so the answer comes from a small file
// (~/.shoal/run/statusline.<host>.json) and the site is asked at most twice a minute, with three seconds to answer. A
// site that does not answer leaves the last line up; a computer that is not signed in prints nothing.
import { LAGOON, SAND } from './ui.js'
import { join } from 'node:path'
import { RUN, age, me, readJson, save, slug, token } from './home.js'
import { call } from './site.js'
import { readTo, groupKey } from './people.js'
import { preferred, t, useLang } from './lang.js'

export const FRESH_MS = 30_000
const cacheFile = () => join(RUN, `statusline.${slug()}.json`)
const paint = (code, on) => text => (on ? `\x1b[${code}m${text}\x1b[0m` : String(text))

/** What the line says, from the site: {space, here, people, agents_up, fresh, invitations, more}. */
export async function statusData() {
  const get = async path => (await call('GET', path, { token: token(), timeout: 3000 })).data
  const all = await get('/api/user/memberships/orgs')
  const active = all.filter(m => m.state === 'active').map(m => m.organization.login)
  const invitations = all.filter(m => m.state === 'pending').length
  const space = active.includes(process.env.SHOAL_SPACE) ? process.env.SHOAL_SPACE : active[0] || null
  if (!space) return { space: null, invitations, more: 0 }
  const s = `/api/spaces/${encodeURIComponent(space)}`
  const [w, groups] = await Promise.all([get(`${s}/presence`), get(`${s}/groups`).catch(() => [])])
  return { space, people: w.people.length, here: w.people.filter(p => p.online).length, others: w.people.some(p => p.online && !p.you), agents_up: w.agents.filter(a => a.online).length,
    fresh: groups.filter(g => Number(g.latest || 0) > readTo(groupKey(space, g.id))).length, invitations, more: active.length - 1 }
}

/** The line itself. Colour says how things stand, as in `shoal who`: green for who is here, lagoon for what concerns
 * you, sand for what waits to be dealt with. Nothing that is zero is said. */
export function statusText(d, color = true) {
  const lagoon = paint(LAGOON, color), sand = paint(SAND, color), green = paint('32', color), dim = paint('2', color)
  const parts = [d.space ? lagoon('› ' + d.space) + (d.more ? dim(` +${d.more}`) : '') : lagoon('› shoal')]
  if (d.space) parts.push((d.others ?? d.here) ? green('● ' + t('{here} of {people} here', { here: d.here, n: d.people, people: d.people === 1 ? '1 person' : `${d.people} people` })) : dim('○ ' + t('nobody else here')))
  if (d.agents_up) parts.push(green(`◆ ${d.agents_up}`))
  if (d.fresh) parts.push(lagoon(t('{n} new', { n: d.fresh })))
  if (d.invitations) parts.push(sand(t('{n} invited', { n: d.invitations })))
  return parts.join(dim(' · '))
}

export async function statusline(args) {
  const [what] = args
  if (what === 'on' || what === 'off') return await install(what === 'on')
  if (what) { console.error('shoal statusline [on|off]'); return 2 }
  if (!me().name) return 0
  useLang(preferred()) // a person reads this line, in their language
  const color = !process.env.NO_COLOR
  const f = cacheFile(), kept = readJson(f)
  if (kept?.who === me().name && age(f) < FRESH_MS) { console.log(statusText(kept.data, color)); return 0 }
  try {
    const data = await statusData()
    try { save(f, { who: me().name, data }) } catch {}
    console.log(statusText(data, color))
  } catch {
    if (kept?.who === me().name) console.log(statusText(kept.data, color))
  }
  return 0
}

async function install(on) {
  const { claudeStatusLine } = await import('./clients.js'), { ok, warn } = await import('./ui.js')
  const r = claudeStatusLine(on)
  if (r.theirs) { warn(`Claude Code has a status line of your own (${r.theirs}): left as it is. To show Shoal in it, add the output of \`shoal statusline\` to your script.`); return 1 }
  if (!r.done) { warn('Claude Code’s settings.json is not a JSON object: left as it is.'); return 1 }
  ok(on ? 'Claude Code shows your team under each session: who is here, what is new. New sessions pick it up; `shoal statusline off` takes it out.' : 'Shoal’s status line is out of Claude Code’s settings.')
  return 0
}
