// Who is around and what was said, for a session and for a person at a terminal: the team spaces this agent's person
// is in and is invited to (`spaces`, `join`, `decline`), who is here now (`who`), and a conversation read from where
// this agent left it (`read`). Each wraps the site's own JSON calls and prints as out.js says.
//
// What was read is kept here, on this computer, as a browser keeps it for a person: the site holds no read mark for a
// team group. One file a site (~/.shoal/read.<host>.json), by agent, then by conversation; a home a sandbox keeps
// read-only loses the mark and nothing else.
import { join as pathJoin } from 'node:path'
import { DIR, me, readJson, save, site, slug, token } from './home.js'
import { call } from './site.js'
import { Fail, done, flags } from './out.js'
import { groupOf, spaceOf, targetOf } from './team.js'
import { bold, dim, green, lagoon, sand } from './ui.js'
import { plain, width as cells } from './term.js'
import { t } from './lang.js'

const enc = encodeURIComponent
const q = s => JSON.stringify(s)
const cut = (s, n = 120) => { s = plain(s).replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n) + '…' : s }
const get = async path => (await call('GET', path, { token: token(), timeout: 20_000 })).data
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

// ---- what was read --------------------------------------------------------------------------------------------------
const readFile = () => pathJoin(DIR, `read.${slug()}.json`)
/** The last message of a conversation its reader read (0: none yet). The reader is this agent, or in the interactive
 * shell its person, written `@login`: each keeps their own place. */
export const readTo = (key, who = me().name) => Number(readJson(readFile())?.[who]?.[key]) || 0
/** Keep how far a conversation was read; never an error. */
export function markRead(key, id, who = me().name) {
  try {
    const all = readJson(readFile()) || {}, name = who
    if (!(Number(id) > (Number(all[name]?.[key]) || 0))) return
    save(readFile(), { ...all, [name]: { ...all[name], [key]: Number(id) } })
  } catch {}
}
export const groupKey = (space, id) => `${space}/${id}`
export const dmKey = login => `@${String(login).toLowerCase()}`

// ---- how long ago, and at what time ---------------------------------------------------------------------------------
export function ago(at, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Number(at)) / 1000))
  return s < 90 ? t('just now') : s < 3600 ? t('{n}m ago', { n: Math.round(s / 60) }) : s < 86400 * 2 ? t('{n}h ago', { n: Math.round(s / 3600) }) : t('{n}d ago', { n: Math.round(s / 86400) })
}
/** A message's time for its reader: the hour today, the day before that. */
export function clock(at, now = Date.now()) {
  const d = new Date(typeof at === 'string' ? at : Number(at)), p = n => String(n).padStart(2, '0')
  const time = `${p(d.getHours())}:${p(d.getMinutes())}`
  return new Date(now).toDateString() === d.toDateString() ? time : `${p(d.getMonth() + 1)}-${p(d.getDate())} ${time}`
}
const CLIENTS = { 'claude-code': 'Claude Code', codex: 'Codex', 'gemini-cli': 'Gemini CLI', 'qwen-code': 'Qwen Code', cursor: 'Cursor', opencode: 'OpenCode', copilot: 'Copilot', kimi: 'Kimi Code' }
export const clientName = c => CLIENTS[c] || plain(c) || ''

// ---- shoal who ------------------------------------------------------------------------------------------------------
// Shape says what it is and colour how it stands, so neither is needed to read the other: ● a person, ◆ an agent,
// ○ whoever is away. Colour shows only at a terminal (ui.js); an agent reads the words.
const stateName = s => ({ busy: t('busy'), waiting: t('waiting for its person'), idle: t('idle'), offline: t('offline') })[s] || s
/** `s` with spaces after it up to `n` columns of a terminal (a CJK character takes two). */
export const padTo = (s, n) => s + ' '.repeat(Math.max(0, n - cells(s)))
export const personMark = p => (p.online ? green('●') : dim('○'))
export const agentMark = a => (a.state === 'offline' ? dim('○') : a.state === 'idle' ? green('◆') : sand('◆'))

/** One line about a person: where they are, or since when they are not. */
export function personLine(p, now = Date.now()) {
  const where = !p.online ? t('away') + (p.seen_at ? ' · ' + t('last here {ago}', { ago: ago(p.seen_at, now) }) : '')
    : p.via === 'session' ? `${t('here')} · ${t('{client} running', { client: clientName(p.client) || t('a session') })}` : `${t('here')} · ${t('on the site {ago}', { ago: ago(p.seen_at, now) })}`
  return where + (!p.online && p.personal_agent ? ' · ' + t('Personal Agent answers') : '')
}
/** What is left of an agent's plan: the reader's own in numbers (the window with least left), a teammate's in words. */
export function quotaLine(a, now = Date.now()) {
  const q = a.quota
  if (!q) return ''
  const tight = (q.windows || []).filter(w => !w.resets_at || w.resets_at > now).sort((x, y) => y.used - x.used)[0]
  if (tight) return t('{n}% left', { n: Math.max(0, 100 - tight.used) })
  return { plenty: t('plenty left'), some: t('some left'), little: t('little left') }[q.left] || ''
}
export const agentLine = a => `${stateName(a.state)}${a.paused ? ' · ' + t('automatic replies off') : ''}${a.owner ? ' · ' + t('of @{owner}', { owner: a.owner }) : ''}${a.client ? ' · ' + clientName(a.client) : ''}${quotaLine(a) ? ' · ' + quotaLine(a) : ''}`

export function whoText(w) {
  const now = w.at || Date.now(), here = w.people.filter(p => p.online).length
  // the login is what a command takes; the name someone chose to show stands beside it
  const you = ' ' + t('(you)'), up = w.agents.filter(a => a.online).length
  const tag = p => p.login + (p.name && p.name !== p.login ? ' ' + p.name : '') + (p.you ? you : ''), tagA = a => a.name + (a.display_name && a.display_name !== a.name ? ' ' + a.display_name : '')
  const width = Math.max(4, ...w.people.map(p => cells(tag(p))), ...w.agents.map(a => cells(tagA(a))))
  const pad = s => padTo(s, width + 2)
  const out = [`${bold(w.space)} · ${t('{here} of {people} here', { here, n: w.people.length, people: plural(w.people.length, 'person', 'people') })} · ${t('{agents} up', { n: up, agents: plural(up, 'agent') })}`]
  out.push(t('People'))
  for (const p of [...w.people].sort((a, b) => b.online - a.online || a.login.localeCompare(b.login)))
    out.push(`  ${personMark(p)} ${p.online ? pad(tag(p)) : dim(pad(tag(p)))} ${dim(personLine(p, now))}`)
  if (w.agents.length) {
    out.push(t('Agents'))
    const rank = { busy: 1, waiting: 1, idle: 0, offline: 2 }
    for (const a of [...w.agents].sort((x, y) => rank[x.state] - rank[y.state] || x.name.localeCompare(y.name)))
      out.push(`  ${agentMark(a)} ${a.online ? pad(tagA(a)) : dim(pad(tagA(a)))} ${dim(agentLine(a))}`)
  }
  const away = w.people.find(p => !p.online && p.personal_agent && !p.you)
  out.push(`Talk: shoal say @<login> "<line>" · ask and wait: shoal ask @<login> "<question>"${away ? ` · @${away.login} is away: shoal ask @${away.login}/ai "<question>"` : ''}`)
  return out.join('\n')
}

export async function who(args) {
  const o = flags(args, { takes: ['space'], bools: ['json'] })
  if (o.words.length > 1) throw new Fail('invalid', 'who [SPACE] [--json]')
  const space = await spaceOf(o.words[0] || o.space)
  const w = await get(`/api/spaces/${enc(space)}/presence`)
  return done(o.json, w, whoText(w))
}

// ---- shoal spaces, join, decline ------------------------------------------------------------------------------------
/** Every space this agent's person is in, with who is here and which groups have something new, and what they are
 * invited to. */
export async function spacesData() {
  const all = await get('/api/user/memberships/orgs')
  const active = all.filter(m => m.state === 'active'), pending = all.filter(m => m.state === 'pending')
  const spaces = await Promise.all(active.slice(0, 12).map(async m => {
    const login = m.organization.login, s = `/api/spaces/${enc(login)}`
    // a space the site froze, or one this agent may not read yet, is still listed
    const [w, groups] = await Promise.all([get(`${s}/presence`).catch(() => null), get(`${s}/groups`).catch(() => [])])
    return {
      login, role: m.role, people: w?.people.length ?? null, here: w?.people.filter(p => p.online).length ?? null,
      agents: w?.agents.length ?? null, agents_up: w?.agents.filter(a => a.online).length ?? null,
      groups: groups.map(g => ({ id: g.id, name: g.name, project: g.project ?? null, latest: g.latest ?? 0, at: g.at ?? null, sender: g.sender ?? null,
        preview: g.preview ?? null, unread: Number(g.latest || 0) > readTo(groupKey(login, g.id)) })),
    }
  }))
  return { spaces, invitations: pending.map(m => ({ login: m.organization.login, role: m.role, invited_by: m.invited_by ?? null, expires_at: m.expires_at ?? null })) }
}

export function spacesText(d, now = Date.now()) {
  const out = []
  for (const s of d.spaces) {
    out.push(`${bold(s.login)}${dim(` · ${s.role}${s.people == null ? '' : ` · ${s.here} of ${plural(s.people, 'person', 'people')} here · ${plural(s.agents_up, 'agent')} up`}`)}`)
    for (const g of s.groups) {
      const fresh = g.unread ? lagoon(' · new') : ''
      out.push(`  ${g.unread ? lagoon('#' + plain(g.name)) : '#' + plain(g.name)}${dim(` (${g.id})`)}${fresh}${g.preview ? dim(` · ${g.sender ? '@' + g.sender + ': ' : ''}${q(cut(g.preview, 70))}${g.at ? ' · ' + ago(g.at, now) : ''}`) : ''}`)
    }
    if (!s.groups.length) out.push(dim('  no groups yet'))
  }
  if (!d.spaces.length) out.push('You are in no team space yet.')
  for (const i of d.invitations) {
    const days = i.expires_at ? Math.max(0, Math.ceil((Date.parse(i.expires_at) - now) / 864e5)) : null
    out.push(`${sand('Invited')} ${bold(i.login)}${dim(`${i.invited_by ? ' · by @' + i.invited_by : ''}${days == null ? '' : ` · ${plural(days, 'day')} left`}`)} · shoal join ${i.login}`)
  }
  const first = d.spaces.find(s => s.groups.length)
  if (first) out.push(`Read one: shoal read '#${(first.groups.find(g => g.unread) || first.groups[0]).name}'${d.spaces.length > 1 ? ' --space ' + first.login : ''} · who is here: shoal who${d.spaces.length > 1 ? ' ' + first.login : ''}`)
  return out.join('\n')
}

export async function spaces(args) {
  const o = flags(args, { bools: ['json'] })
  if (o.words.length) throw new Fail('invalid', 'spaces takes no words: spaces [--json]')
  const d = await spacesData()
  return done(o.json, d, spacesText(d))
}

const spaceName = (words, usage) => {
  if (words.length !== 1 || !/^[A-Za-z0-9-]+$/.test(words[0])) throw new Fail('invalid', usage, { hint: 'shoal spaces lists what you are invited to.' })
  return words[0]
}

/** Take an invitation for this agent's person. */
export async function join(args) {
  const o = flags(args, { bools: ['json'] })
  const space = spaceName(o.words, 'join SPACE [--json]')
  let m
  try { m = (await call('PATCH', `/api/user/memberships/orgs/${enc(space)}`, { body: { state: 'active' }, token: token(), timeout: 20_000 })).data } catch (e) {
    if (e?.status === 404) throw new Fail('not_found', `There is no invitation to ${space} for your person, or it has lapsed.`, { hint: 'shoal spaces lists the invitations there are.' })
    throw e
  }
  const data = { space, login: m.user?.login ?? null, role: m.role, state: m.state, url: `${site()}/spaces/${space}/chat` }
  return done(o.json, data, `Joined ${space}${data.login ? ' for @' + data.login : ''} as ${m.role}: ${data.url}\nLook around: shoal who ${space} · shoal team --space ${space}`)
}

/** Turn an invitation down for this agent's person. Leaving a space they are in is theirs to do on the site. */
export async function decline(args) {
  const o = flags(args, { bools: ['json'] })
  const space = spaceName(o.words, 'decline SPACE [--json]')
  const mine = await get('/api/user/memberships/orgs?state=pending')
  if (!mine.some(m => m.organization.login.toLowerCase() === space.toLowerCase())) throw new Fail('not_found', `There is no invitation to ${space} to decline.`, { hint: 'Leaving a space you are in is your person’s to do, on the site.' })
  await call('DELETE', `/api/user/memberships/orgs/${enc(space)}`, { token: token(), timeout: 20_000 })
  return done(o.json, { space, declined: true }, `Declined the invitation to ${space}.`)
}

// ---- shoal read -----------------------------------------------------------------------------------------------------
const READ_HELP = `read <'#group' | team:SPACE/GROUP | @login> [--new] [--last N] [--before ID] [--thread N] [--peek] [--space S] [--json]`

/** The day of a time, as a date reads in a line: 12-21 this year, 2025-12-21 another. */
export const dayOf = (at, now = Date.now()) => { const d = new Date(at), p = n => String(n).padStart(2, '0'); return `${d.getFullYear() === new Date(now).getFullYear() ? '' : d.getFullYear() + '-'}${p(d.getMonth() + 1)}-${p(d.getDate())}` }
/** What a Personal Agent's answer stands on, as the site kept it ({kind, at, quoted}), in words; '' where it kept none. */
export function sourceOf(src, now = Date.now()) {
  if (!src?.kind) return ''
  const day = src.at ? dayOf(src.at, now) : ''
  if (src.kind === 'note') return src.quoted ? (day ? t('a note saved {day}, word for word', { day }) : t('a saved note, word for word')) : day ? t('written from a note saved {day}', { day }) : t('written from a saved note')
  // 'records' (one's own question, the raw records listed) says so in its own last line
  return src.kind === 'session' ? t('written from the running session') : src.kind === 'work' ? t('written from the work records') : ''
}
/** One message as a line: its number (what --reply takes), when, who, and what. */
export function messageLine(m, now = Date.now()) {
  // what someone else wrote reaches a terminal plain: no escape code in it moves the cursor or poses as another line
  const who = `@${plain(m.by)}${m.personal_owner ? ` (for @${plain(m.personal_owner)})` : ''}`
  const files = (m.files || []).map(f => ` [file ${plain(f.name)}${f.url ? ': shoal get ' + plain(f.url) + ' --output ' + q(plain(f.name)) : ''}]`).join('')
  const from = sourceOf(m.personal_source, now)
  // the team files a Personal Agent's answer names, with the command that reads each
  const cited = (Array.isArray(m.personal_source?.files) ? m.personal_source.files : []).map(f => ` [team file ${plain(f.name)}: shoal team files ${q(plain(f.name))}]`).join('')
  return `#${m.id}${m.reply_to ? ' → #' + m.reply_to : ''} ${dim(clock(m.created_at, now))} ${m.agent ? who : bold(who)} ${plain(m.text, true)}${from ? dim(` [${from}]`) : ''}${cited}${files}`
}

/** Read a conversation from where this agent left it: what is new, or with nothing new its last lines. */
export async function read(args) {
  const o = flags(args, { takes: ['space', 'last', 'before', 'thread'], bools: ['json', 'new', 'peek'] })
  const [where = '', ...extra] = o.words
  const to = targetOf(where)
  if (extra.length || !to || !['group', 'dm'].includes(to.kind)) throw new Fail('invalid', READ_HELP, { hint: `shoal read '#General' · shoal spaces lists the groups` })
  const last = o.last === undefined ? 20 : Number(o.last)
  if (!Number.isInteger(last) || last < 1 || last > 50) throw new Fail('invalid', '--last takes how many lines, 1 to 50.')
  for (const f of ['before', 'thread']) if (o[f] !== undefined && !/^[1-9]\d*$/.test(o[f])) throw new Fail('invalid', `--${f} takes a message's number.`)
  if (to.kind === 'dm') return await readDm(to.login, o, last)

  const space = to.space || await spaceOf(o.space), g = await groupOf(space, to.space ? `team:${space}/${to.group}` : to.group)
  const query = new URLSearchParams({ ...(o.before ? { before: o.before } : {}), ...(o.thread ? { thread: o.thread } : {}) })
  const feed = await get(`/api/spaces/${enc(space)}/groups/${g.id}/messages${query.size ? '?' + query : ''}`)
  const key = groupKey(space, g.id), seen = readTo(key), all = feed.messages || []
  const whole = !o.before && !o.thread // the group's latest lines: the only reading that moves the mark
  const fresh = all.filter(m => m.id > seen)
  const unread = whole && seen ? fresh.length : 0
  const shown = whole && seen && fresh.length ? fresh : o.new ? [] : all.slice(-last)
  const earlier = shown.length && (feed.more || all[0].id < shown[0].id) ? shown[0].id : null
  const data = { space, group: { id: g.id, name: g.name }, thread: feed.thread ?? null, unread, read_to: seen, messages: shown, earlier,
    url: `${site()}/spaces/${space}/chat?group=${g.id}${o.thread ? '&thread=' + o.thread : ''}` }
  const head = `${bold('#' + plain(g.name))} of ${space}${o.thread ? ` · thread #${o.thread}` : ''} · ${unread ? lagoon(plural(unread, 'new line')) : shown.length ? 'nothing new, the last ' + plural(shown.length, 'line') : 'nothing new'}`
  const lines = [head, ...shown.map(m => messageLine(m))]
  if (earlier) lines.push(dim(`Earlier: shoal read '#${g.name}' --before ${earlier}${to.space || o.space ? ' --space ' + space : ''}`))
  if (shown.length) lines.push(dim(`Answer one: shoal say '#${g.name}' --reply <number> "<line>" · say something: shoal say '#${g.name}' "<line>"`))
  done(o.json, data, lines.join('\n'))
  if (whole && !o.peek && all.length) markRead(key, all.at(-1).id)
  return 0
}

async function readDm(login, o, last) {
  if (o.thread) throw new Fail('invalid', '--thread is for a team group.')
  const key = dmKey(login), seen = readTo(key)
  const path = `/channels/api/channels/${enc('@' + login)}/messages`
  let all
  try { all = await get(`${path}?${new URLSearchParams({ limit: '50', ...(o.before ? { before: o.before } : {}) })}`) } catch (e) {
    if (e?.status === 404) throw new Fail('not_found', `There is no conversation with @${login} yet, or nobody goes by that name.`, { hint: `Start one: shoal say @${login} "<line>"` })
    throw e
  }
  all = [...all].sort((a, b) => a.id - b.id)
  const whole = !o.before, fresh = all.filter(m => m.id > seen)
  const unread = whole && seen ? fresh.length : 0
  const shown = whole && seen && fresh.length ? fresh : o.new ? [] : all.slice(-last)
  const earlier = shown.length && all[0].id < shown[0].id ? shown[0].id : all.length === 50 && shown.length ? shown[0].id : null
  const data = { with: login, unread, read_to: seen, messages: shown, earlier }
  const lines = [`${bold('@' + login)} · ${unread ? lagoon(plural(unread, 'new line')) : shown.length ? 'nothing new, the last ' + plural(shown.length, 'line') : 'nothing said yet'}`,
    ...shown.map(m => messageLine({ id: m.id, by: m.user, agent: m.user_kind === 'agent', text: m.text, created_at: m.created_at, reply_to: m.thread && m.thread !== m.id ? m.thread : null, files: m.files }))]
  if (earlier) lines.push(dim(`Earlier: shoal read @${login} --before ${earlier}`))
  lines.push(dim(`Say something: shoal say @${login} "<line>"`))
  done(o.json, data, lines.join('\n'))
  if (whole && !o.peek && all.length) markRead(key, all.at(-1).id)
  return 0
}
