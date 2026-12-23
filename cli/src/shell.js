// `shoal`, typed alone at a terminal: the team spaces of the person sitting there, as themselves. They see who is here,
// read what was said, and talk: to a group, to a person, to an agent. One conversation is the current one, named at the
// left of the status bar, and what they type goes there. `#` picks a group and `@` a person or an agent, from a list;
// Tab goes to the next conversation with something new, Ctrl+K to any, Esc back to the one before.
//
// The screen is the terminal's own scrollback with a foot on the window's last rows (a rule, the line being written,
// a rule, the status bar) and a list above those while one is open: messages are printed and stay, as in any shell,
// and only the rows at the foot are drawn again. Shape says what something is and colour how it stands (people.js): ● a person, ◆ an agent,
// ○ whoever is away; green here or idle, sand busy, dim away; the lagoon blue is kept for what concerns the reader.
//
// The parts that decide what is shown are plain functions of a state, tested without a terminal (test/shell.test.js);
// run() at the foot is the only part that reads keys and writes to the screen.
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { DIR, ENTRY, Exit, VERSION, deviceName, gone, host, keep, pref, readJson, setPref, site, slug, stored, write } from './home.js'
import { computer, observeInventory, offline, peers, readAhead, requestRefresh, sessionRef } from './inventory.js'
import { nativeCommand, resumeError, sessionAccess } from './remote.js'
import { openByDefault, otherComputers, reporting, together, turnedOff } from './devices.js'
import { notify } from './notify.js'
import { SiteError, actAs, call } from './site.js'
import { ended as hasEnded, halt, heard, sent as handed } from './sent.js'
import { agentLine, ago, clientName, clock, groupKey, markRead, padTo, personLine, quotaLine, readTo, sourceOf } from './people.js'
import { claudeAgentsSoon, forkCommand, heldElsewhere, launch, projectOf, projectSessions, resumeCommand, sessionBin, sessionTurns, startCommand, turnsOf } from './project.js'
import { MEET, chooseLang, lang, meetLine, preferred, refusal, t, useLang } from './lang.js'
import { flow, rich } from './rich.js'
import { between, charWidth, edit, field, fit, keyReader, plain, rowBy, rowsOf, width } from './term.js'
import { LAGOON, SAND, fishBeside } from './ui.js'
import { doingText } from './live.js'
import { newSea, pulseBars, quotaBar, swim, water } from './lanes.js'
import { leftOf, plansHere } from './plans.js'

const paint = code => text => `\x1b[${code}m${text}\x1b[0m`
const lagoon = paint(LAGOON), sand = paint(SAND), green = paint('32'), red = paint('31'), dim = paint('2'), bold = paint('1')
const enc = encodeURIComponent
const cut = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' '); return s.length > n ? s.slice(0, n) + '…' : s }
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

// ---- the state, and what is read out of it ----------------------------------------------------------------------------
/** @returns the state of a shell just opened for `login`. */
// ---- what was typed before -------------------------------------------------------------------------------------------
// ↑ and ↓ on the line walk the lines sent from it, newest first, as a shell's own do; the line being written when the walk
// began is kept, and ↓ past the newest brings it back. Kept between runs in a file only its person reads, one per site.
const HISTORY = 200
export const newHistory = (list = []) => ({ list: list.filter(x => typeof x === 'string' && x).slice(-HISTORY), at: null, draft: '' })
/** The line ↑ (or ↓) leads to from this one, or null where there is none that way. */
export function recall(h, text, up) {
  if (up) {
    if (h.at === null) { if (!h.list.length) return null; h.draft = text; h.at = h.list.length }
    if (h.at === 0) return null
    return h.list[--h.at]
  }
  if (h.at === null) return null
  if (++h.at < h.list.length) return h.list[h.at]
  h.at = null
  return h.draft
}
/** A line that was sent joins them: once, however often it is sent in a row. */
export function remember(h, text) {
  h.at = null; h.draft = ''
  text = text.trimEnd() // a command completed from the list ends in a space
  if (!text.trim() || h.list.at(-1) === text) return false
  h.list.push(text)
  if (h.list.length > HISTORY) h.list.splice(0, h.list.length - HISTORY)
  return true
}
/** Where they are kept between runs. A file that cannot be read or written costs the history and nothing else. */
export const historyFile = (path = join(DIR, `history.${slug()}.json`)) => ({
  load: () => { const l = readJson(path); return Array.isArray(l) ? l : [] },
  save: list => { try { write(path, JSON.stringify(list.slice(-HISTORY)) + '\n', 0o600) } catch {} },
})

/** What the first screen showed last, so that the next `shoal` has something to stand on at once, before the site has
 * answered: names and whether something was unread, nothing anybody wrote. */
export const homeFile = (path = join(DIR, `home.${slug()}.json`)) => ({
  load: me => { const h = readJson(path); return h?.me === me && Array.isArray(h.spaces) ? h : null },
  save: st => {
    const spaces = st.spaces.map(s => ({ login: s.login, role: s.role, people: s.people.map(({ login, name, you }) => ({ login, name, you, online: !!you })),
      agents: s.agents.map(({ name, display_name, owner, client, device }) => ({ name, display_name, owner, client, device, online: false })), groups: s.groups.map(({ id, name, latest }) => ({ id, name, latest, unread: false })) }))
    try { keep(path, { me: st.me, spaces }) } catch {}
  },
  clear: () => gone(path),
})

export const newState = login => ({ me: login, spaces: [], invitations: [], dms: {}, cur: null, prev: null, line: { text: '', at: 0 }, files: [], picker: null, loaded: false, lines: new Map(), resent: new Set() })
export const sameTalk = (a, b) => !!a && !!b && a.kind === b.kind && (a.kind === 'group' ? a.space === b.space && a.id === b.id : a.login === b.login)
/** A conversation's name as it is written: #group, @login, and @login/ai for a Personal Agent asked in private. */
export const nameOf = t => (t.kind === 'group' ? '#' + t.name : '@' + t.login + (t.kind === 'pa' ? '/ai' : ''))
const keyOf = t => (t.kind === 'group' ? groupKey(t.space, t.id) : nameOf(t))
/** The private conversation with `login`'s Personal Agent, where they keep one (the current space's first), else null.
 * One's own answers from what the records say of oneself, and nobody else sees it. */
/** Whether a line asks something: what a Personal Agent can stand in for. A greeting or a thanks waits for the person. */
export const asks = text => /[?？]|吗|什么|怎么|怎样|如何|哪|谁|几点|多少|是否|能不能|有没有/.test(String(text))
export function paOf(st, login) {
  const want = String(login).toLowerCase()
  for (const s of [...st.spaces].sort((a, b) => (b.login === st.cur?.space) - (a.login === st.cur?.space))) {
    const p = (s.people || []).find(x => x.login.toLowerCase() === want && x.personal_agent)
    if (p) return { kind: 'pa', login: p.login, space: s.login, mine: !!p.you, person: p, me: st.me }
  }
  return null
}

/** Everyone a person can talk to, each once: the people of their spaces, their Personal Agents, and the agents. */
export function everyone(st) {
  const seen = new Map()
  for (const s of st.spaces) {
    for (const p of s.people || []) if (!p.you && !seen.has(p.login)) seen.set(p.login, { kind: 'dm', login: p.login, person: p, space: s.login })
    for (const a of s.agents || []) if (!seen.has(a.name)) seen.set(a.name, { kind: 'dm', login: a.name, agent: a, space: s.login })
  }
  return [...seen.values()]
}
/** The names people and agents chose to show, by login (lower case): {ada: '林夏'}. A login is what is typed after @;
 * the name is what is read. */
export function namesOf(st) {
  const names = {}
  for (const s of st.spaces) {
    for (const p of s.people || []) if (p.name && p.name !== p.login) names[p.login.toLowerCase()] = p.name
    for (const a of s.agents || []) if (a.display_name && a.display_name !== a.name) names[a.name.toLowerCase()] = a.display_name
  }
  return names
}
/** What someone is called where they are read about: their name, else their login. */
export const called = (st, login) => namesOf(st)[String(login).toLowerCase()] || login
/** Someone where they are listed, to be read and to be written to: `林夏 @ada`, or the login alone. */
const tagOf = (st, login) => { const n = namesOf(st)[String(login).toLowerCase()]; return n ? `${n} @${login}` : login }
/** A conversation's title where it is read: a person's name before their @login. */
const titleOf = (st, t) => (t.kind === 'dm' && namesOf(st)[t.login.toLowerCase()] ? `${called(st, t.login)} @${t.login}` : t.kind === 'pa' && namesOf(st)[t.login.toLowerCase()] ? `${called(st, t.login)}/ai @${t.login}/ai` : nameOf(t))
export const groupsOf = st => st.spaces.flatMap(s => (s.groups || []).map(g => ({ kind: 'group', space: s.login, id: g.id, name: g.name, unread: !!g.unread, preview: g.preview, sender: g.sender, at: g.at })))
/** The conversations with something new, the current one left out: groups first, then people. */
// A line written to the reader comes before what was said in a group: it is theirs to answer. Each carries its last line.
export const fresh = st => [...everyone(st).filter(t => st.dms[t.login.toLowerCase()]).map(t => ({ ...t, ...st.dms[t.login.toLowerCase()] })), ...groupsOf(st).filter(g => g.unread)].filter(t => !sameTalk(t, st.cur))

const markOf = t => (t.kind === 'pa' && t.mine ? lagoon('◆') : t.kind === 'group' ? (t.unread ? lagoon('#') : dim('#')) : t.agent ? (t.agent.state === 'offline' ? dim('○') : t.agent.state === 'idle' ? green('◆') : sand('◆')) : t.person?.online ? green('●') : dim('○'))
// An agent takes direct messages from its own person only; anyone else hands it work by naming it in a group.
export const reachable = (st, t) => !t.agent || t.agent.owner === st.me
const tr = t // where a conversation is the `t` at hand
const WORK = () => t('what you send is work for it'), NAME_IT = () => t('name it in a group to hand it work')
const about = (st, t, now) => (t.kind === 'group' ? `${t.space}${t.unread ? ' · ' + tr('new') : ''}${t.preview ? ` · ${t.sender ? called(st, t.sender) + ': ' : ''}${cut(t.preview, 40)}` : ''}`
  : t.kind === 'pa' ? (t.mine ? tr('your Personal Agent: it answers from your records, and only you see it') : tr('their Personal Agent answers, from what they saved')) : t.agent ? `${agentLine(t.agent)} · ${reachable(st, t) ? WORK() : NAME_IT()}` : personLine(t.person, now))

/** Every command the shell takes, once: the list under `/` and /help are both made from it, and command() below takes
 * each (test/shell.test.js holds the two to each other). {name, also: other names, args: how what follows is written,
 * about, needs: whether it does nothing without what follows, so that Enter in the list completes it instead} */
export const commands = () => [
  { name: 'home', args: '', about: t('your spaces, who is here, what is new') },
  { name: 'who', args: t('[space]'), about: t('who is here in this space') },
  { name: 'spaces', args: '', about: t('list all team spaces') },
  { name: 'reply', args: t('[@name|number] <words>'), about: t('answer the last line someone else wrote here, or the one named'), needs: true },
  { name: 'retry', args: t('[number]'), about: t('send work an agent could not take to it once more') },
  { name: 'handoff', args: t('@agent [number]'), about: t('give work to another agent: what one failed at or finished, with its thread'), needs: true },
  { name: 'usage', also: ['quota'], args: '', about: t('what is left of each agent’s plan, and when it starts again') },
  { name: 'allow', args: t('[number]'), about: t('let a session of your agent run what it asks leave for') },
  { name: 'deny', args: t('[number]'), about: t('do not let it') },
  { name: 'earlier', args: '', about: t('older lines of this conversation') },
  { name: 'find', args: t('<words>|<number>'), about: t('look through what was said, in every group and to you; a number goes there'), needs: true },
  { name: 'files', args: t('[path]'), about: t('the team files of this space: a folder, or a file to read') },
  { name: 'send', args: t('<file>…'), about: t('put files in this conversation'), needs: true },
  { name: 'session', args: t('[filter]'), about: t('view all sessions across devices and projects') },
  { name: 'project', args: t('[filter]'), about: t('filter home and /session by project · all clears') },
  { name: 'dispatch', args: t('<session> <what to do>'), about: t('give work to a session on another of your computers; what it answers comes back here') },
  { name: 'race', args: t('[claude codex*2] <task> [&& <check>]'), about: t('one task to several agents at once, each in a copy of the project; watch them and take the best') },
  { name: 'switch', args: t('[number] [claude|codex]'), about: t('go on with a session in the other client, which is told where things stand') },
  { name: 'recall', args: t('<words>|<number>'), about: t('find what was said in earlier sessions, on all your computers; a number asks that one'), needs: true },
  { name: 'consult', args: t('<session> <question>'), about: t('ask an earlier session: a copy of it answers from what it knows, and it is not changed'), needs: true },
  { name: 'sessions', also: ['agents', 'ss'], args: t('[filter]'), about: t('this project’s sessions here, and the team’s: go on in one, peek, or write to it') },
  { name: 'resume', also: ['r'], args: t('<number>'), about: t('go on in one of those sessions'), needs: true },
  { name: 'fork', args: t('<number>'), about: t('go on from a copy of one of them, which leaves the session itself as it is'), needs: true },
  { name: 'share', args: t('<number> [#group]'), about: t('show one of your sessions in a group: a line that names its agent there reaches it'), needs: true },
  { name: 'unshare', args: t('<number>'), about: t('stop showing it'), needs: true },
  { name: 'claude', args: t('[words]'), about: t('start a Claude Code session in this folder; /exit there brings you back here') },
  { name: 'codex', args: t('[words]'), about: t('start a Codex session in this folder; /quit or Ctrl+D there brings you back here') },
  { name: 'meet', args: t('@name [what about]'), about: t('your Personal Agent and theirs work out a time; you confirm it'), needs: true },
  { name: 'answered', args: t('[<number> <answer>]'), about: t('what your Personal Agent said for you, and putting one right') },
  { name: 'open', args: '', about: t('this conversation on the site') },
  { name: 'join', args: t('[space]'), about: t('take an invitation') },
  { name: 'decline', args: t('[space]'), about: t('turn an invitation down') },
  { name: 'motion', args: '[on|off]', about: t('whether the fish on the first screen move') },
  { name: 'notify', args: '[on|off]', about: t('this computer’s notifications, while this window is not in front') },
  { name: 'lang', also: ['language'], args: '[zh|en]', about: t('the language of this screen') },
  { name: 'help', also: ['?'], args: '', about: t('every command, and the keys') },
  { name: 'signout', args: '', about: t('sign this terminal out') },
  { name: 'quit', also: ['q', 'exit'], args: '', about: t('leave (Ctrl+D)') },
]
// ---- work given to another computer (dispatch.js) ---------------------------------------------------------------------
const HANDED = { sending: () => t('on its way'), starting: () => t('starting'), waiting: () => t('waits for the one before it'), running: () => t('at work'), done: () => t('done'), failed: () => t('not done'), stopped: () => t('stopped') }
const handedMark = s => (s.state === 'done' ? green('✓') : hasEnded(s) ? sand('✗') : lagoon('↗'))
const givenTo = s => [s.device, s.project, s.fresh ? t('a new session') : s.title].filter(Boolean).map(x => plain(x)).join(' · ')
const handedAt = s => (s.ask && s.state === 'done' ? t('answered') : s.ask && s.state === 'running' ? t('thinking') : s.ask && s.state === 'failed' ? t('no answer') : HANDED[s.state]?.() || s.state)
const handedLine = s => `${handedMark(s)} ${givenTo(s)} ${dim(`${handedAt(s)} · ${s.id.slice(0, 8)} · ${cut(plain(s.text.split('\n')[0]), 60)}`)}`
/** The sessions `recall` found, numbered: whose computer and project, when, and the lines that hold the words. */
export function recallLines(r, w = 100, now = Date.now()) {
  if (!r.hits.length) return [dim(t('No earlier session holds “{words}”. Fewer or shorter words find more.', { words: r.words.join(' ') })), ...unheardLines(r)]
  const lit = new RegExp(`(${r.words.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi')
  const out = r.held < r.words.length ? [dim(t('No session holds all of these words; these hold {n} of {all}.', { n: r.held, all: r.words.length }))] : []
  r.hits.forEach((h, i) => {
    out.push(fit(`${lagoon(String(i + 1).padStart(2))} ${bold(plain(h.title || h.branch || t('Untitled session')))} ${dim([h.device, h.project, clientName(h.kind), ago(h.at, now)].join(' · '))}`, w - 1))
    for (const l of h.lines) out.push(...rowsOf(`${l.role === 'user' ? t('you') : clientName(h.kind)}: ${plain(l.text)}`, Math.max(20, w - 6)).slice(0, 2).map(x => '     ' + x.replace(lit, y => lagoon(y))))
  })
  return [...out, dim('  ' + t('/recall <number> asks one of them') + (r.more ? ' · ' + t('{n} more: add a word', { n: r.more }) : '')), ...unheardLines(r)]
}
const unheardLines = r => [...r.unheard.map(u => dim('  ' + (u.why === 'away' ? t('{device} is away: not looked through', { device: u.device }) : u.why === 'shut' ? t('{device} lets no other computer in: not looked through', { device: u.device }) : t('{device} did not answer', { device: u.device })))),
  ...(r.partly ? [dim('  ' + t('time ran out before the oldest sessions'))] : [])]
/** How it ended: a line that says so, then what was answered. */
export function handedEnd(s) {
  const head = `${handedMark(s)} ${bold(givenTo(s))} ${dim(handedAt(s))}`
  if (s.state !== 'done') return [head, ...(s.why ? [refusal(s.why)] : [])]
  return [head, ...plain(s.answer || '', true).split('\n'),
    ...(s.denied?.length ? [dim(t('It was refused what it would have had to ask for: {tools}.', { tools: s.denied.join(', ') }))] : []),
    ...(s.aside ? [dim(t('A window there has this session open: it shows this once it is opened again.'))] : [])]
}

const commandName = name => name.toLowerCase().replace(/^sessioin$/, 'session')
const usage = c => '/' + c.name + (c.args ? ' ' + c.args : '')
/** The commands that what was typed after `/` names: those whose name begins with it, then those with another name
 * that does, then those that only have it somewhere, each in the table's order. [{kind: '/', cmd, label, about, hit}],
 * `hit` the part of the label typed, to be lit. */
export function commandsFor(q) {
  q = commandName(q)
  const out = []
  for (const cmd of commands()) {
    const also = (cmd.also || []).find(a => a.startsWith(q)) || (cmd.also || []).find(a => a.includes(q))
    const rank = cmd.name.startsWith(q) ? 4 : also?.startsWith(q) ? 3 : cmd.name.includes(q) ? 2 : also ? 1 : 0
    if (!rank) continue
    const at = rank === 4 || rank === 2 ? 1 + cmd.name.indexOf(q) : 0
    out.push({ kind: '/', cmd, rank, label: usage(cmd), mark: '', about: cmd.about + (rank === 3 || rank === 1 ? ' · /' + also : ''), hit: at && q ? [at, at + q.length] : null })
  }
  return out.sort((a, b) => b.rank - a.rank)
}
/** The line once a command is taken from the list: its name in place of what was typed, and a space after it where
 * something follows it. */
export function takeCommand({ text }, p, i) {
  const rest = text.slice(p.to), word = '/' + i.cmd.name + (i.cmd.args && !rest.startsWith(' ') ? ' ' : '')
  return { text: word + rest, at: word.length }
}

/** The list a line being written calls for, or null: `/…` the commands, `#…` the groups, `@…` people and agents (with a person's
 * Personal Agent as `login/ai` under them), and with `jump` every conversation. Those with something new, then those
 * who are here, come first. {kind, from, items: [{label, mark, about, take}], index} */
/** The lines sent before that hold what is typed, newest first and each once: Ctrl+R. */
export function pastPicker(list, q) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  return { kind: 'past', from: 0, index: 0, items: [...new Set([...list].reverse())].filter(x => words.every(w => x.toLowerCase().includes(w))).map(text => ({ text, label: text.replace(/\s*\n\s*/g, ' ⏎ '), about: '' })) }
}
/** The keys, for `?` on an empty line. */
const KEYS = () => [['# @', t('a group, a person or an agent')], ['/', t('the commands')], ['Tab', t('the next unread')], ['Esc', t('back to the one before')],
  ['Ctrl+K', t('jump to any')], ['Ctrl+R', t('search what you sent before')], ['↑ ↓', t('the lines you sent before')], ['Option+← →', t('by word')],
  ['Ctrl+W Ctrl+U', t('take off a word, the line')], ['Ctrl+Y', t('put it back')], ['Ctrl+J', t('a new line')], ['Ctrl+L', t('clear the screen')], ['Ctrl+Z', t('to your shell; fg comes back')], ['Ctrl+C ×2', t('leave')]]
export function keyRows(w) {
  const all = KEYS(), two = w >= 84, half = Math.ceil(all.length / (two ? 2 : 1)), cell = ([k, what]) => lagoon(padTo(k, 15)) + what
  return Array.from({ length: half }, (_, i) => fit('  ' + (two ? padTo(fit(cell(all[i]), Math.floor(w / 2) - 4), Math.floor(w / 2) - 2) + (all[i + half] ? cell(all[i + half]) : '') : cell(all[i])), w))
}
export function pickerFor(st, jump = false, now = Date.now()) {
  const { text, at } = st.line, head = text.slice(0, at)
  const names = namesOf(st)
  // a row says the name beside the login, and what is typed finds either
  const row = (t, label) => { const name = t.kind !== 'group' && names[t.login.toLowerCase()]; return { target: t, label, name: name || '', mark: markOf(t), about: (name ? name + (t.kind === 'pa' ? '/ai' : '') + ' · ' : '') + about(st, t, now) } }
  const has = (label, q) => !q || label.toLowerCase().includes(q.toLowerCase())
  const hasIt = (i, q) => has(i.label.slice(1), q) || has(i.name, q)
  // a name that starts with what was typed comes before one that only has it somewhere
  // the name itself, typed whole, is first: @bob then Enter is bob, though bob-bot is up and bob is away
  const starts = (i, q) => (!q ? 0 : [i.label.slice(1).replace(/\/ai$/, ''), i.name].some(n => n.toLowerCase() === q.toLowerCase()) ? 2 : i.label.slice(1).toLowerCase().startsWith(q.toLowerCase()) ? 1 : 0)
  const order = (a, b) => rank(b, st) - rank(a, st) || a.label.localeCompare(b.label)
  if (jump) {
    const q = text.trim()
    const own = paOf(st, st.me)
    const items = [...groupsOf(st).map(g => row(g, '#' + g.name)), ...(own ? [row(own, nameOf(own))] : []), ...everyone(st).filter(t => reachable(st, t)).map(t => row(t, '@' + t.login))].filter(i => has(i.label, q) || has(i.name, q)).sort((a, b) => starts(b, q) - starts(a, q) || order(a, b))
    return { kind: 'jump', from: 0, items, index: 0 }
  }
  const project = /^\/project\s+(.*)$/i.exec(text)
  if (project) return { kind: 'project', items: projectChoices(st.catalog, project[1]), index: 0 }
  // a command while its name is being written: `/` first on the line, and no space typed yet
  const c = /^\/(\S*)$/.exec(head)
  if (c) return { kind: '/', from: 0, to: at + /^\S*/.exec(text.slice(at))[0].length, items: commandsFor(c[1]), index: 0 }
  const g =/^#([^\s#]*)$/.exec(head)
  if (g) return { kind: '#', from: 0, items: groupsOf(st).map(x => row(x, '#' + x.name)).filter(i => has(i.label.slice(1), g[1])).sort((a, b) => starts(b, g[1]) - starts(a, g[1]) || order(a, b)), index: 0 }
  const m = /(^|\s)@([\p{L}\p{N}_\/-]*)$/u.exec(head)
  if (!m || /^\s*\/(?:sessions?|sessioin|ss|agents)\s/i.test(head)) return null
  const items = [], own = paOf(st, st.me)
  if (own) items.push(row(own, nameOf(own)))
  for (const t of everyone(st)) {
    if (!m[2] && t.agent && !agentOnline(t.agent)) continue
    items.push(row(t, '@' + t.login))
    const pa = t.person?.personal_agent && paOf(st, t.login)
    if (pa) items.push(row(pa, nameOf(pa)))
  }
  const shown = items.filter(i => hasIt(i, m[2])).sort((a, b) => starts(b, m[2]) - starts(a, m[2]) || rank(b, st) - rank(a, st) || a.label.replace('/ai', '').localeCompare(b.label.replace('/ai', '')) || a.label.length - b.label.length)
  return { kind: '@', from: head.length - m[2].length - 1, items: shown, index: 0 }
}
const rank = (i, st) => { const t = i.target; return t.kind === 'pa' && t.mine ? 4 : t.kind === 'group' ? (t.unread ? 2 : 0) : (st.dms[t.login.toLowerCase()] ? 2 : 0) + (t.person?.online || (t.agent && t.agent.state !== 'offline') ? 1 : 0) }

/** What a finished line means: {do: 'go', to} · {do: 'say', to, text} · {do: 'command', name, args} · {do: 'tell', text}. */
const sizeOf = p => { try { const f = statSync(p); return f.isFile() ? f.size : -1 } catch { return -1 } }
/** The files a text names, when that is all it is: [{path, name, size}]. A file dragged onto a terminal arrives as its
 * path, pasted: its spaces escaped with a backslash, or the whole in quotes, or a file:// address, several with spaces
 * between. Every word must be a file that is there, else it is text and this is []. */
export function filesIn(text, size = sizeOf) {
  const words = []
  let w = '', quote = null, open = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) { if (c === quote) quote = null; else w += c === '\\' && quote === '"' && i + 1 < text.length ? text[++i] : c; continue }
    if (c === "'" || c === '"') { quote = c; open = true; continue }
    if (c === '\\' && i + 1 < text.length) { w += text[++i]; open = true; continue }
    if (c === ' ' || c === '\n') { if (open) words.push(w); w = ''; open = false; continue }
    w += c; open = true
  }
  if (open) words.push(w)
  const place = x => { try { return x.startsWith('file://') ? decodeURIComponent(new URL(x).pathname) : x.startsWith('~/') ? join(homedir(), x.slice(2)) : x } catch { return x } }
  const found = list => list.map(place).map(path => ({ path, name: basename(path), size: isAbsolute(path) ? size(path) : -1 }))
  // a path copied as it is, its spaces bare, is one file and not several words
  for (const list of [quote ? [] : words, [text.trim()]]) { const f = found(list); if (f.length && f.every(x => x.size >= 0)) return f }
  return []
}
const bytes = n => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)
/** How many files one message takes. */
export const MOST_FILES = 4

export function parseLine(st, text) {
  // a name written after @ is that person's login: the site, and everyone's agents, know them by it
  let line = text.trim()
  for (const [login, name] of Object.entries(namesOf(st)).sort((a, b) => b[1].length - a[1].length)) line = line.replaceAll('@' + name, '@' + (login === st.me.toLowerCase() ? st.me : everyone(st).find(x => x.login.toLowerCase() === login)?.login || login))
  if (!line) return { do: 'nothing' }
  if (line.startsWith('/')) { const [name, ...args] = line.slice(1).split(/\s+/); return { do: 'command', name: commandName(name), args, rest: line.slice(1 + name.length).trim() } }
  const g = /^#(\S+)$/.exec(line)
  if (g) {
    const all = groupsOf(st), want = g[1].toLowerCase()
    const hit = all.find(x => x.name.toLowerCase() === want && x.space === (st.cur?.space ?? x.space)) || all.find(x => x.name.toLowerCase() === want) || all.find(x => x.name.toLowerCase().startsWith(want))
    return hit ? { do: 'go', to: hit } : { do: 'tell', text: t('No group {name} in your spaces. Type # to see them.', { name: line }) }
  }
  const p = /^@([\w-]+)(\/ai)?(?:\s+([\s\S]+))?$/.exec(line)
  // A Personal Agent: one's own is always asked in private; a teammate's too, unless the line is written in a group,
  // where it is asked in front of everyone.
  const mine = !!p && p[1].toLowerCase() === st.me.toLowerCase()
  if (p && p[2] && (mine || !p[3] || st.cur?.kind !== 'group')) {
    const pa = paOf(st, p[1])
    if (!pa && !mine && !everyone(st).some(x => x.login.toLowerCase() === p[1].toLowerCase())) return { do: 'tell', text: t('Nobody in your spaces goes by @{name}. Type @ to see who is there.', { name: p[1] }) }
    if (!pa) return { do: 'tell', text: mine ? t('Your Personal Agent is off. Turn it on in your team space on the site.') : t('@{name} has no Personal Agent on.', { name: p[1] }) }
    return p[3] ? { do: 'say', to: pa, text: p[3] } : { do: 'go', to: pa }
  }
  if (p && !p[2] && (!p[3] || !st.cur)) {
    const hit = everyone(st).find(t => t.login.toLowerCase() === p[1].toLowerCase())
    if (!hit) return { do: 'tell', text: t('Nobody in your spaces goes by @{name}. Type @ to see who is there.', { name: p[1] }) }
    if (!reachable(st, hit)) return { do: 'tell', text: t('@{name} takes direct messages from @{owner} only: go to a group with #, then write "@{name} <what to do>".', { name: hit.login, owner: hit.agent.owner }) }
    return p[3] ? { do: 'say', to: hit, text: p[3] } : { do: 'go', to: hit }
  }
  if (!st.cur) return { do: 'tell', text: t('Pick a conversation first: # for a group, @ for a person or an agent.') }
  return { do: 'say', to: st.cur, text: line }
}

// ---- what is drawn ----------------------------------------------------------------------------------------------------
/** The status bar: at the left where the reader is and what waits for them, at the right what the keys do now. */
export function statusBar(st, cols, now = Date.now()) {
  const sep = dim(' · '), cur = st.cur, left = []
  if (!cur) left.push(lagoon('› shoal') + dim(` @${st.me}`))
  else if (cur.kind === 'group') {
    const s = st.spaces.find(x => x.login === cur.space), people = s?.people || []
    // counted as the first screen counts them: the reader among them
    const n = people.length, here = people.filter(p => p.online).length
    left.push(lagoon(`› ${cur.space} #${cur.name}`), people.some(p => p.online && !p.you) ? green('● ' + t('{here} of {people} here', { here, n, people: plural(n, 'person', 'people') })) : dim('○ ' + t('nobody else here')))
  } else if (cur.kind === 'pa') {
    left.push(lagoon(`› ${nameOf(cur)}`), dim(cur.mine ? t('your Personal Agent · only you see this') : t('@{name}’s Personal Agent · asked in private', { name: cur.login })))
    if (cur.thinking) left.push(sand(turning(now) + ' ' + t('thinking…') + lasting(cur.thinkingSince, now)))
  } else {
    const who = everyone(st).find(x => x.login === cur.login) || cur
    left.push(lagoon(`› ${titleOf(st, cur)}`), who.agent ? `${markOf(who)} ${agentLine(who.agent)}${dim(' · ' + WORK())}`
            // a Personal Agent answers what is asked of its person in a group; a direct line waits for the person
      : who.person ? `${markOf(who)} ${personLine(who.person, now)}` : dim(t('not in your spaces now')))
  }
  const news = fresh(st).length // what waits elsewhere is said above the line (notice), not here
  // the keys' hints give way before where the reader is does: the long ones, then the short ones, then none
  const [long, short] = st.picker ? st.picker.kind === 'keys' ? [t('any key closes this'), ''] : [t('↑↓ choose · ⇥ take · esc close'), '↑↓ ⇥ esc'] : [`${news ? t('⇥ next new') + ' · ' : ''}${t('# groups · @ people · ^K jump · /help')}`, '/help']
  const l = left.join(sep)
  if (st.leaving) return between(l, sand(t('Ctrl+C again to leave')), cols)
  // what the reader waits for, or that the site does not answer, stands where the keys are said
  const wait = st.busy && now - st.busy.at > 200 ? lagoon(turning(now)) + dim(` ${st.busy.text}${lasting(st.busy.at, now)}`) : st.away ? sand('○ ' + t('no connection, trying again')) : ''
  if (wait) return between(l, wait, cols)
  return between(l, dim(width(l) + width(long) + 2 <= cols ? long : short), cols)
}

const LIST = 8
const TURNS = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
/** What turns while something is under way, and for how long it has been once that is worth saying. */
export const turning = (now = Date.now()) => (pref('motion') === false || process.env.NO_COLOR ? '◌' : TURNS[Math.floor(now / 100) % TURNS.length])
const lasting = (since, now) => { const s = Math.floor((now - since) / 1000); return since && s >= 2 ? ` ${s < 60 ? s + 's' : `${Math.floor(s / 60)}m ${s % 60}s`}` : '' }
/** The lines on their way in this conversation: said here, not yet taken by the site. */
export const onItsWay = (st, now = Date.now()) => (st.outbox || []).filter(o => sameTalk(o.to, st.cur) && !st.lines.has(o.id)).map(o =>
  `${now - o.at > 250 ? lagoon(turning(now)) : dim('·')} ${dim(plain(o.text || o.files.map(f => f.name).join(', ')))}${dim(lasting(o.at, now))}`)
/** What waits elsewhere, for the row above the line: the newest of what is new in another conversation, else an
 * invitation; '' when nothing does. It is where the eye is while writing, so it says one thing. */
export function notice(st, cols) {
  // a session of the reader's agent stands still until they answer: before anything written to them
  const ask = st.asks?.[0]
  if (ask) return `${sand('● ' + t('{agent} asks leave', { agent: called(st, ask.agent) }))}${dim('  ' + cut(ask.text, Math.max(12, cols - 60)) + '  ')}${lagoon('/allow ' + ask.id)}${dim(' · ')}${lagoon('/deny ' + ask.id)}${st.asks.length > 1 ? dim(' · ' + t('+{n} more', { n: st.asks.length - 1 })) : ''}`
  const news = fresh(st), first = news[0], more = news.length > 1 ? dim(' · ' + t('+{n} more', { n: news.length - 1 })) : ''
  if (first) {
    const where = titleOf(st, first)
    const what = first.preview ? `${first.sender ? called(st, first.sender) + ': ' : ''}${cut(first.preview, Math.max(12, cols - 44))}` : first.kind === 'group' ? t('something new') : t('wrote to you')
    return `${lagoon('● ' + where)}${dim('  ' + what)}${more}${dim('  ⇥')}`
  }
  const i = st.invitations[0]
  return i ? `${sand('● ' + t('invited to {space}', { space: i.login }))}${dim(`  /join ${i.login}`)}${st.invitations.length > 1 ? dim(' · ' + t('+{n} more', { n: st.invitations.length - 1 })) : ''}` : ''
}
/** The rows at the foot: {lines, over, row, column}, the cursor's place among them. From the top: the list being chosen
 * from (`over` rows of it: they stand over what was said, the rest has its own rows), the files attached, what waits
 * elsewhere (to the right), then the line to write on between two rules, and under it the status bar: where the reader
 * is, who is there, which keys do what. */
export function footer(st, cols, now = Date.now()) {
  const lines = [], w = Math.max(20, cols - 1), p = st.picker
  if (p?.kind === 'sessions') return sessionScreen(st, p, Math.max(1, cols - 1), now)
  if (p?.kind === 'keys') lines.push(...keyRows(w))
  else if (p) {
    const limit = p.kind === 'project' ? Math.max(1, Math.min(LIST, (st.rows || 24) - 8)) : LIST
    const top = Math.max(0, Math.min(p.index - limit + 1, p.items.length - limit)), first = Math.max(0, top)
    const cmd = p.kind === '/', name = p.kind === 'past' ? 1 : Math.min(cmd ? 32 : 24, Math.max(...p.items.map(i => width(i.label)), 6))
    if (!p.items.length) lines.push(dim('  ' + (p.kind === 'past' ? t('nothing sent before holds that') : cmd ? t('No such command: /help lists them all') : t('nothing by that name'))))
    for (const [n, i] of p.items.slice(first, first + limit).entries()) {
      const on = first + n === p.index, pad = ' '.repeat(Math.max(0, name - width(i.label)))
      // a command: the part typed lit in it, the one chosen in the lagoon blue; a name: the one chosen in bold
      const ink = s => (on && s ? lagoon(s) : s), [a, b] = i.hit || [0, 0]
      const label = cmd ? ink(i.label.slice(0, a)) + (b > a ? bold(ink(i.label.slice(a, b))) : '') + ink(i.label.slice(b)) + pad : on ? bold(i.label + pad) : i.label + pad
      lines.push(fit(`${on ? lagoon('›') : ' '} ${i.mark ? i.mark + ' ' : ''}${label}  ${dim(i.about)}`, w))
    }
    if (p.items.length > first + limit) lines.push(dim('  ' + t('… {n} more', { n: p.items.length - first - limit })))
  }
  const over = lines.length
  const files = st.files || [], where = st.cur ? nameOf(st.cur) : ''
  if (files.length) lines.push(fit(`${lagoon('+')} ${files.map(f => `${bold(f.name)} ${dim(bytes(f.size))}`).join(dim(' · '))}  ${dim(t('⌫ on an empty line takes the last off'))}`, w))
  if (!p) for (const l of onItsWay(st, now).slice(-3)) lines.push(fit(l, w))
  const work = p ? '' : workRow(st, now)
  if (work) lines.push(fit(work, w))
  const waits = p || st.home ? '' : notice(st, w) // the first screen says it itself
  if (waits) lines.push(between('', waits, w))
  lines.push(dim('─'.repeat(w)))
  const jump = p?.kind === 'jump', prompt = jump ? t('jump to') + ' › ' : p?.kind === 'past' ? t('search') + ' › ' : '› '
  const room = w - width(prompt), line = field(st.line.text, st.line.at, room), top = lines.length
  const placeholder = () => {
    if (jump) return t('a group, a person or an agent')
    if (p?.kind === 'past') return t('words of a line you sent')
    if (files.length) return where ? t(files.length === 1 ? 'a line to go with it, or Enter to send to {where}' : 'a line to go with them, or Enter to send to {where}', { where }) : t('# a group or @ someone to send to')
    if (where) return t('write to {where}', { where })
    const all = t('/session all sessions')
    const full = t('# a group · @ someone · /session all sessions · /help')
    if (st.home) { const down = t('↓ choose a session · # a group · @ someone · / commands'); if (width(down) <= room) return down }
    return [full, t('# group @ person /session all sessions'), all + ' · /help', all].find(h => width(h) <= room) || '/session'
  }
  const hint = st.home && !p && st.chosen && st.hint && !st.line.text ? pickHint(st.hint, room) : ''
  lines.push(lagoon(prompt) + (line.rows[0] || (st.line.text ? '' : hint || dim(fit(placeholder(), room)))))
  lines.push(...line.rows.slice(1).map(r => '  ' + r))
  lines.push(dim('─'.repeat(w)))
  lines.push(fit(statusBar(st, w, now), w))
  return { lines, over, row: top + line.row, column: (line.row ? 2 : width(prompt)) + line.column }
}

function projectChoices(catalog, input) {
  const projects = new Map(), names = new Map()
  for (const { row, device } of catalog?.items || []) {
    const { group, project } = row
    if (!projects.has(group)) {
      projects.set(group, { group, label: project, aliases: new Set(), devices: new Set(), count: 0, at: 0 })
      if (!names.has(project)) names.set(project, [])
      names.get(project).push(group)
    }
    const entry = projects.get(group)
    entry.count++
    entry.at = Math.max(entry.at, row.at)
    entry.current ||= !!row.current
    entry.aliases.add(project.toLowerCase())
    entry.devices.add(device)
  }
  const q = input.trim().toLowerCase()
  for (const ids of names.values()) ids.sort()
  const choices = [...projects.values()].sort((a, b) => Number(b.aliases.has(q)) - Number(a.aliases.has(q)) ||
    Number(!!b.current) - Number(!!a.current) || b.at - a.at).map(p => {
    const ids = names.get(p.label)
    const label = ids.length > 1 ? p.label + ' #' + (ids.indexOf(p.group) + 1) : p.label
    const count = t(p.count === 1 ? '1 session' : '{n} sessions', { n: p.count })
    return { group: p.group, label, about: [count, ...p.devices].join(' · '), aliases: p.aliases }
  }).filter(p => p.label.toLowerCase().includes(q) || [...p.aliases].some(name => name.includes(q)))
  if (!q || q === 'all' || q === '全部' || q === t('All projects').toLowerCase())
    choices.unshift({ group: null, label: t('All projects'), about: t('{n} projects', { n: projects.size }) })
  return choices
}

const agentOnline = a => a.online !== false && a.state !== 'offline'

function spaceLine(s) {
  const people = s.people || [], here = people.filter(p => p.online).length
  const n = (s.agents || []).filter(agentOnline).length
  return bold(s.login) + dim('  ' + t('{here} of {people} here', { here, n: people.length, people: plural(people.length, 'person', 'people') }) +
    (n ? ' · ' + t(n === 1 ? '1 agent online' : '{n} agents online', { n }) : ''))
}

/** What the keys do on the row chosen on the first screen: said where the line would be written, as long as it fits. */
export function pickHint(pick, room) {
  const k = (key, what) => lagoon(key) + dim(' ' + what)
  const move = k('↑↓', t('move')), back = k('Esc', t('back'))
  const does = pick.ask ? [k('y', t('allow')), k('n', t('deny'))] : pick.talk ? [k('Enter', t('open'))] : pick.race ? [k('Enter', t('watch it'))]
    : [k('Enter', pick.more ? t('all {n}', { n: pick.more }) : t('open')), k('Space', t('preview')), ...(pick.item?.info.local ? [] : [k('D', t('hand it a task'))])]
  for (const parts of [[...does, move, back], [...does, back], does, does.slice(0, 1)]) { const line = parts.join(dim(' · ')); if (width(line) <= room) return line }
  return ''
}
/** A row of the first screen by what it leads to: a session is the same one however the list around it changes. */
const homeId = item => item.device + ' ' + (item.row.ref || item.row.key || item.row.title)
const DONE_FOR = 8000, CAME_FOR = 2600, WIPE = 320
/**
 * What has changed on the first screen since it was last looked at, kept on `st` for homeLayout: a session that was at
 * work and has ended (`st.done`: shown as done where it ran for a few seconds, its fish swimming out), and a
 * conversation or a question that has just come (`st.came`: drawn in from the left once, and marked for a moment).
 * The first look notes what is there and marks none of it. Returns the milliseconds until the next of them is over, 0
 * with none: the screen is drawn again then.
 */
export function homeNews(st, now = Date.now()) {
  st.done ??= new Map(); st.came ??= new Map()
  const items = st.catalog?.items || [], at = i => ['waiting', 'working'].includes(i.row.state) && !offline(i.info, now)
  const active = new Set(items.filter(at).map(homeId))
  if (st.wasActive) for (const id of st.wasActive) if (!active.has(id) && items.some(i => homeId(i) === id && !['waiting', 'working'].includes(i.row.state))) st.done.set(id, now)
  if (st.catalog) st.wasActive = active
  for (const [id, since] of st.done) if (active.has(id) || now - since >= DONE_FOR) st.done.delete(id)
  const here = new Set([...fresh(st).map(d => 'talk ' + keyOf(d)), ...(st.asks || []).map(q => 'ask ' + q.id)])
  if (st.wasHere) for (const id of here) if (!st.wasHere.has(id)) st.came.set(id, now)
  if (st.loaded) st.wasHere = here
  for (const [id, since] of st.came) if (!here.has(id) || now - since >= CAME_FOR) st.came.delete(id)
  const ends = [...[...st.done.values()].map(x => x + DONE_FOR), ...[...st.came.values()].map(x => x + CAME_FOR)]
  return ends.length ? Math.max(1, Math.min(...ends) - now) : 0
}

/** What a space holds now, for a first screen with room to say it: who is there, which agents are up and what they
 * do, and the last word in its groups, each of those a row that leads into the group. */
function spaceRows(st, s, now, row) {
  const out = []
  const people = (s.people || []).filter(p => p.online), agents = (s.agents || []).filter(agentOnline)
  // the reader alone in a space is what its line says already
  const names = people.some(p => p.login !== st.me) ? people.slice(0, 6).map(p => (p.login === st.me ? t('you') : called(st, p.login))) : []
  const busy = agents.filter(a => ['busy', 'waiting'].includes(a.state))
  const up = [...busy, ...agents.filter(a => !busy.includes(a))].slice(0, 4).map(a => (a.state === 'busy' ? sand('◆ ') : a.state === 'waiting' ? sand('◇ ') : dim('◇ ')) + called(st, a.name) + (a.state === 'busy' ? dim(' ' + t('busy')) : a.state === 'waiting' ? dim(' ' + t('waiting for its person')) : ''))
  const who = [names.length ? green('● ') + names.join(dim(' · ')) + (people.length > names.length ? dim(' +' + (people.length - names.length)) : '') : '', ...up].filter(Boolean)
  if (who.length) out.push({ draw: () => '    ' + who.join('   ') })
  // a group with something new is said above, under Unread: here the last word of the others
  const groups = [...(s.groups || [])].filter(g => g.preview && !g.unread).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 2)
  for (const g of groups) {
    const d = { kind: 'group', space: s.login, id: g.id, name: g.name }
    out.push(row({ id: 'group ' + keyOf(d), talk: d }, (w, ink) => fit('  ' + dim('#') + ink(g.name) + '  ' + dim((g.sender ? called(st, g.sender) + ': ' : '') + plain(g.preview || '') + (g.at ? ' · ' + ago(g.at, now) : '')), w)))
  }
  return out
}

/** The first screen: {lines, picks, lanes}. `picks` are its rows that lead somewhere, by their line; `lanes` are the
 * rows of water, which are drawn again on their own as the fish swim. From the top: what waits for the reader, each
 * computer with what runs on it, what ran last, the spaces. */
export function homeLayout(st, now = Date.now()) {
  const cols = (st.cols || 80) - 1, w = Math.min(cols, 132)
  const room = Math.max(1, (st.rows || 24) - footer({ ...st, picker: null }, cols + 1, now).lines.length)
  const names = st.spaces.map(s => s.login)
  const info = st.catalog?.devices || []
  const active = [], recent = []
  for (const item of st.catalog?.items || []) {
    const { row, info } = item
    if (row.archived || (st.projectFilter && st.projectFilter.group !== row.group)) continue
    if (!offline(info, now) && ['waiting', 'working'].includes(row.state)) active.push(item)
    else recent.push(item)
  }
  const byTime = (a, b) => Number(!!b.row.current) - Number(!!a.row.current) || b.row.at - a.row.at
  active.sort(byTime)
  recent.sort(byTime)
  // a session that has just ended stays where it ran for a moment, marked done; then it is one of the recent ones
  const done = st.done || new Map(), ended = recent.filter(i => done.has(homeId(i)))
  // What a program ran with no window (a listener's turn, a script's, a test's) is not what its person looks for
  // here, and sessions of one name in one place are one row: the newest, with how many they are.
  const listed = [], byName = new Map()
  for (const i of recent) {
    if (i.row.headless || done.has(homeId(i))) continue
    const k = [i.device, i.label, plain(i.row.title)].join('\n'), had = byName.get(k)
    if (had) { had.more = (had.more || 1) + 1; continue }
    const one = { ...i }
    byName.set(k, one)
    listed.push(one)
  }
  const waiting = active.filter(i => i.row.state === 'waiting'), working = active.filter(i => i.row.state === 'working')
  const asks = st.asks || [], stands = asks.length + waiting.length

  const sum = [info.length > 1 && t('{n} computers here', { n: info.filter(d => !offline(d, now)).length }), working.length && lagoon(t('{n} at work', { n: working.length })), stands && sand(t(stands === 1 ? '1 waits for you' : '{n} wait for you', { n: stands }))].filter(Boolean)
  const who = `${tagOf(st, st.me).replace(/^(?!.* @)/, '@')}${names.length ? ' · ' + cut(names.join(', '), 40) : ''}`
  // The mark is three rows where they are there to give; a window that needs its rows for what goes on has it in one,
  // with who is here beside it. Which it is is known once what the screen holds is: it goes on top then.
  const mark = tall => [...(tall ? fishBeside([`${bold('Shoal')} ${dim('v' + VERSION)}`, dim(who), dim(host())], lagoon)
    : [fit(`  ${lagoon("><(('>")}  ${bold('Shoal')} ${dim('v' + VERSION + ' · ' + who + ' · ' + host())}`, w)]), ...(room >= 16 ? [''] : [])]
  const out = []
  const project = lagoon('/project') + '  ' + bold(st.projectFilter?.label || t('All projects'))
  const right = st.said && now - st.said.at < 6000 ? dim(st.said.text) : sum.map(x => (x.startsWith('\x1b') ? x : dim(x))).join(dim(' · '))
  const ways = fit(project, Math.max(10, w - 12)) + '    ' + lagoon('/session')
  out.push(right ? between(ways, right, w) : ways)
  if (st.unlisted) out.push(dim(t('Your other computers do not list this one: shoal devices on')))

  const picks = [], lanes = [], blocks = []
  const add = (head, rows, limit, more = {}) => { if (rows.length || more.lone) blocks.push({ head, rows, limit: Math.min(limit, rows.length), count: 0, ...more }) }
  // the row chosen is marked as in the shell's lists; a row's `pick` says what it leads to
  const came = st.came || new Map(), wipes = pref('motion') !== false
  const row = (pick, draw) => ({ pick, draw: () => {
    const on = st.chosen === pick.id, since = came.get(pick.id), line = draw(w - 2, on ? bold : x => x)
    if (since === undefined) return (on ? lagoon('› ') : '  ') + line
    // just come: drawn in from the left once, and marked until it has been there a moment
    const e = now - since
    return (on ? lagoon('› ') : lagoon('▸ ')) + (wipes && e < WIPE ? fit(line, Math.max(2, Math.ceil((w - 2) * (1 - (1 - e / WIPE) ** 2)))) : line)
  } })
  const text = line => ({ draw: () => line })
  const pickOf = item => ({ id: homeId(item), item, ...(item.more ? { more: item.more } : {}) })
  // Only what tells two rows apart is said on each of them; what all of them share is said once, over the recent ones.
  const seen = [...active, ...ended, ...listed.slice(0, 9)], differs = of => new Set(seen.map(of)).size > 1
  const vary = { label: !st.projectFilter && differs(i => i.label), device: differs(i => i.device), kind: differs(i => i.row.kind) }
  const where = i => [vary.label && i.label, vary.device && i.device, vary.kind && w >= 72 && clientName(i.row.kind)].filter(Boolean).join(' · ')
  const shared = seen.length ? [!vary.label && !st.projectFilter && seen[0].label, !vary.device && info.length > 1 && seen[0].device, !vary.kind && clientName(seen[0].row.kind)].filter(Boolean).join(' · ') : ''
  const heading = i => plain(i.row.title) || t('Untitled session')
  const tail = i => (i.more ? t('{n} sessions', { n: i.more }) : '')
  // on a wide window the columns stand near each other, not at the two edges
  let named
  const columns = (lead, i, w, ink) => {
    // as wide as the longest title shown needs, so that where each one is stands in one column, near and whole
    named ??= [...waiting, ...listed.slice(0, 9)].map(x => [width(heading(x)) + (x.more ? width(tail(x)) + 2 : 0), width(where(x))])
    const most = Math.min(64, Math.max(16, ...named.map(x => x[0]))), side = Math.max(0, ...named.map(x => x[1]))
    const place = where(i), more = tail(i), extra = more ? width(more) + 2 : 0
    const wide = Math.min(most, Math.max(12, w - width(lead) - 2 - (side ? Math.min(side, Math.floor(w * 0.45)) + 2 : 0)))
    const title = fit(heading(i), Math.max(4, wide - extra))
    return fit(lead + '  ' + ink(title) + (more ? dim('  ' + more) : '') + (place ? ' '.repeat(Math.max(0, wide - width(title) - extra)) + '  ' + dim(place) : ''), w)
  }

  add(sand('▌') + bold(t('Waiting for you')), [
    ...asks.map(q => row({ id: 'ask ' + q.id, ask: q }, (w, ink) => between(fit(sand('◆ ') + ink(called(st, q.agent)) + '  ' + cut(q.text, 200), w - 20), lagoon('y') + dim(' ' + t('allow') + ' · ') + lagoon('n') + dim(' ' + t('deny')), w))),
    ...waiting.map(i => row(pickOf(i), (w, ink) => columns(sand('◆'), i, w, ink))),
  ], 4)
  const unread = fresh(st)
  add(lagoon('▌') + bold(t('Unread')), unread.map(d => row({ id: 'talk ' + keyOf(d), talk: d }, w => {
    const preview = d.preview ? (d.sender ? called(st, d.sender) + ': ' : '') + plain(d.preview) : ''
    return fit(d.kind === 'dm' ? lagoon('● ' + titleOf(st, d)) + '  ' + (preview || t('wrote to you')) + dim(d.at ? ' · ' + ago(d.at, now) : '')
      : lagoon('#' + d.name + '  ' + t('new')) + (preview ? '  ' + preview : '') + dim(' · ' + d.space), w)
  })), 3)

  // a race of the project this was started in, while it goes on and until one of its results is taken
  const racers = (st.races || []).filter(r => !r.taken && !r.dropped).flatMap(r => r.lanes.filter(l => !['done', 'failed', 'stopped'].includes(l.state)).map(l => ({ id: r.id + l.n, still: false, pulse: l.pulse })))
  add(lagoon('▌') + bold(t('Race')), (st.races || []).filter(r => !r.taken && !r.dropped && !r.cleared && now - r.at < 86_400_000).slice(0, 2).map(r => row({ id: 'race ' + r.id, race: r.id }, (w, ink) =>
    between(ink(fit(plain(r.task.split('\n')[0]), Math.max(12, w - width(raceSaid(r)) - 3))), raceSaid(r), w))), 2, { fish: racers })

  // each computer that has something at work, with its water; the others in a line each
  const mine = [...new Map(st.spaces.flatMap(s => s.agents || []).filter(a => a.owner === st.me && a.device).map(a => [a.name, a])).values()]
  const same = (a, b) => String(a || '').replace(/\.local$/i, '').toLowerCase() === String(b || '').replace(/\.local$/i, '').toLowerCase()
  const leftOn = (name, local) => {
    const by = new Map()
    for (const a of mine) if (same(a.device, name)) { const left = leftOf(a.quota?.windows, now); if (left !== null) by.set(a.client, Math.min(by.get(a.client) ?? 100, left)) }
    // this computer's own are read here, off its clients: newer, and there with no agent of theirs in any space
    if (local) for (const [client, windows] of Object.entries(st.plans || {})) { const left = leftOf(windows, now); if (left !== null) by.set(client, left) }
    return by
  }
  const plans = d => [...leftOn(d.name, d.local)].map(([client, left]) => `${dim(clientName(client))} ${quotaBar(left)}`).join('  ')
  // a plan about used up, with a session of its client here: the other client can go on with it
  const lowest = leftOn(deviceName(), true)
  const short = [...lowest].find(([client, left]) => left <= 10 && (lowest.get(client === 'codex' ? 'claude-code' : 'codex') ?? 0) > 20 && st.project?.sessions?.[0]?.kind === client)
  if (short) add('', [text(sand('◆ ') + t('{client} has {left}% left: /switch has {other} go on with your last session', { client: clientName(short[0]), left: Math.round(short[1]), other: clientName(short[0] === 'codex' ? 'claude-code' : 'codex') }))], 1)
  const quiet = []
  for (const d of info) {
    const here = active.filter(i => i.info === d), over = ended.filter(i => i.info === d), away = offline(d, now)
    const name = (away ? dim('▌') : lagoon('▌')) + bold(d.name), plan = w >= 64 ? plans(d) : ''
    if (!here.length && !over.length) {
      const last = recent.find(i => i.info === d)
      quiet.push(text(between(name + dim('  ' + (away ? t('offline') : t('idle')) + (last ? ' · ' + t('last {ago}', { ago: ago(last.row.at, now) }) : '')), plan, w)))
      continue
    }
    // a fish is as far along its lane as its turn is long (a quarter of an hour is two thirds of the way), and with
    // more than one in a lane each has its session's name beside it; one that is done swims out
    const far = i => (i.row.state === 'working' && i.row.since ? 1 - Math.exp(-Math.max(0, now - i.row.since) / 900_000) : undefined)
    const fish = [...here.slice(0, 8).map(i => ({ id: homeId(i), still: i.row.state === 'waiting', pulse: i.row.pulse, far: far(i), ...(here.length > 1 ? { name: plain(i.row.title) } : {}) })),
      ...over.slice(0, 3).map(i => ({ id: homeId(i), leaving: true }))]
    const at = here.filter(i => i.row.state === 'working')
    const finished = over.map(i => row(pickOf(i), (w, ink) => between(green('✓ ') + ink(fit(heading(i), Math.max(8, w - 4 - width(t('just finished'))))), green(t('just finished')), w)))
    add(between(name, plan, w), [...finished, ...at.map(i => row(pickOf(i), (w, ink) => {
      const { doing, since, pulse } = i.row, minutes = since ? Math.floor((now - since) / 60_000) : 0
      const what = [doing ? doingText(doing) : t('working'), minutes && (minutes < 120 ? t('{n} min', { n: minutes }) : t('{n} h', { n: Math.floor(minutes / 60) }))].filter(Boolean).join(' · ')
      const bars = w >= 72 && pulse ? pulseBars(pulse) + '  ' : ''
      const right = bars + sand(fit(what, w >= 96 ? 36 : 26)) + (w >= 96 && vary.kind ? dim(' · ' + clientName(i.row.kind)) : '')
      const label = vary.label ? i.label : '', title = heading(i)
      return between(ink(fit(title, Math.max(8, w - width(right) - 3 - (w >= 96 ? width(label) + 2 : 0)))) + (w >= 96 && label ? dim('  ' + label) : ''), right, w)
    }))], 4, { fish, lone: true })
  }
  add('', quiet, 4)
  // the project shoal was started in comes first, whatever its age: said, or the times look out of order
  const mineFirst = !st.projectFilter && listed[0]?.row.current && listed.slice(0, 9).some(i => !i.row.current)
  const over = [mineFirst && t('{project} first', { project: listed[0].label }), shared].filter(Boolean).join(' · ')
  add(dim('▌') + bold(t('Recent sessions')) + (over ? dim('  ' + over) : ''), listed.slice(0, 9).map(i => row(pickOf(i), (w, ink) => columns(dim(padTo(ago(i.row.at, now), 9)), i, w, ink))), (st.rows || 24) >= 40 ? 9 : 5)
  add('', st.invitations.map(i => text(sand(t('Invited')) + '  ' + bold(i.login) + '  ' + dim('·') + ' /join ' + i.login)), 2)
  // With rows to spare once everything above has all of its own, each space says who is there and what was last said in it.
  const need = out.length + blocks.reduce((n, b) => n + b.limit + (b.head ? 1 : 0) + (b.fish?.length ? 1 : 0) + 1, 0) + 2 + Math.max(1, Math.min(3, st.spaces.length))
  const top = mark(room >= 24 || need + 3 + (room >= 16 ? 1 : 0) <= room)
  let spare = room - top.length - need
  const roomy = spare > 0, spaces = []
  for (const s of st.spaces.slice(0, roomy ? 6 : 3)) {
    if (spaces.length >= 3 && spare-- <= 0) break
    spaces.push(text('  ' + spaceLine(s)))
    for (const r of roomy ? spaceRows(st, s, now, row) : []) { if (spare-- <= 0) break; spaces.push(r) }
  }
  add(dim('▌') + bold(t('Team spaces')) + dim('  /who ' + t('[space]') + ' · /spaces'), st.spaces.length ? spaces : [text('  ' + (st.loaded ? t('You are in no team space yet.') : lagoon(turning(now)) + dim(' ' + t('reading your spaces…'))))], Math.max(3, spaces.length))

  // a row of each first, then what each is, the water, more rows, and air between them while there is some left
  out.unshift(...top)
  let left = room - out.length
  for (const b of blocks) if (left > 0 && b.rows.length) { b.count++; left-- }
  for (const b of blocks) if (left > 0 && b.head) { b.heading = true; left-- }
  if (w >= 40) for (const b of blocks) if (left > 0 && b.fish?.length && b.heading) { b.wet = true; left-- }
  for (let n = 2; left > 0 && blocks.some(b => b.limit >= n); n++)
    for (const b of blocks) if (b.limit >= n && left > 0) { b.count++; left-- }
  const shown = blocks.filter(b => b.count || b.heading), airy = left >= shown.length
  for (const b of shown) {
    if (airy) out.push('')
    if (b.heading) out.push(b.head)
    if (b.wet) { const n = lanes.length; lanes.push({ line: out.length, fish: b.fish, wide: w - 2 }); out.push('  ' + water(st.sea ||= newSea(), b.fish, w - 2, n)) }
    for (const r of b.rows.slice(0, b.count)) { if (r.pick) picks.push({ ...r.pick, line: out.length }); out.push(r.draw()) }
  }
  return { lines: out.slice(0, room).map(line => fit(line, cols)), picks: picks.filter(p => p.line < room), lanes: lanes.filter(l => l.line < room), waiting: stands, working: working.length }
}
/** How a race stands, in a few words: each runner with its mark. */
const raceSaid = r => r.lanes.map(l => dim(clientName(l.kind)) + ' ' + (l.state === 'done' ? (l.passed === false ? red('✗') : green('✓')) : ['failed', 'stopped'].includes(l.state) ? red('✗') : sand(String(l.steps || 0) + '…'))).join('  ')
export const homeLines = (st, now) => homeLayout(st, now).lines

// ---- the project: the sessions that work in the folder shoal was started in -------------------------------------------
/** How a session stands, as its colour and its word: sand at work or waiting for its person, green where it runs and is
 * idle (Claude Code says so itself, a teammate's is up), dim where it does not run or nothing says that it does. */
const standOf = s => (s.state === 'working' ? [sand, t('working')] : s.state === 'waiting' ? [sand, t('needs you')]
  : s.online === false ? [dim, t('offline')] : s.live || s.online ? [green, t('idle')] : [dim, t('idle')])
/** One session of this computer: its number (what /resume takes), its client, how it stands, its title, where. */
const localLine = (st, s, i, now) => {
  // a worktree is usually named after its branch: said once
  const where = s.where && !(s.branch || '').includes(s.where) ? cut(s.where, 20) : ''
  const rest = [s.branch && cut(s.branch, 28), where, ago(s.at, now), s.shared ? t('seen in #{group}', { group: s.shared }) : ''].filter(Boolean).join(' · ')
  const [ink, word] = standOf(s)
  const lead = `  ${dim(String(i + 1).padStart(2))} ${ink('◆')} ${padTo(clientName(s.kind), 11)} ${ink(word)}  `
  // the title takes what the row has left: a row is one line, whatever the window
  return fit(lead + fit(s.title || '…', Math.max(12, (st.cols || 100) - width(lead) - width(rest) - 4)) + dim('  ' + rest), (st.cols || 100) - 1)
}
/** The project on the first screen: the newest few of its sessions here, and how to see the rest. */
export function projectLines(st, now = Date.now(), most = 4) {
  const p = st.project, list = p?.sessions || []
  if (!list.length) return []
  return [fit(`${bold(p.name)}${dim('  ' + t('{sessions} of Claude Code and Codex in this project, on this computer', { n: list.length, sessions: plural(list.length, 'session', 'sessions') }))}`, (st.cols || 100) - 1),
    ...list.slice(0, most).map((s, i) => localLine(st, s, i, now)),
    dim('  ' + (list.length > most ? t('and {n} more', { n: list.length - most }) + ' · ' : '') + t('/sessions all of them, and the team’s · /resume 1 goes on in one · /claude starts one')), '']
}

// ---- /sessions: the list of them, to choose from ----------------------------------------------------------------------
// Every session of the project on this computer, then the ones the team shows in its groups, on whoever's computer. It
// is a list like the one under # or @ (st.picker, drawn by footer() and moved in by the same keys), with rows of its
// own. Enter on one of this computer hands the terminal to its client; on a teammate's it goes to the group that shows
// it with `@agent ` begun on the line, which is how anyone hands a session work: through the site, never into the
// session from here. Space shows the last turns of the one chosen: from its log here, which is read for this screen
// alone; from the site for one's own on another computer; of anyone else's only what its group shows. `f` on one of
// this computer goes on from a copy of it (/fork): the way on where a Codex conversation is open elsewhere, which the
// row says (`held`, asked once as the list opens, of the Codex ones alone).
// which of the list's three groups a row is in
const groupOf = i => (i.local ? 0 : i.mine ? 1 : 2)
const resumable = i => i?.row && !i.row.archived && (i.info.local
  ? !!sessionRef(i.row) && !!i.row.cwd && isAbsolute(i.row.cwd)
  : /^[a-f0-9]{64}$/.test(i.row.ref || ''))
const projectReadOnly = i => i?.row?.projectReadOnly && i.row.folderIssue === 'missing' && i.row.kind === 'codex' && resumable(i)
const viewOnly = i => !resumable(i) || (i.row.folderIssue && !projectReadOnly(i))
const openMode = (i, access) => projectReadOnly(i) ? 'project-read-only' : access === 'full' && !i.row?.folderIssue ? 'full' : 'read-only'
export function inventoryAction(p, k, access = 'read-only') {
  const i = p.items[p.index], confirm = p.confirm
  p.confirm = null
  if (!resumable(i) || k.pasted || (k.combined && k.name === 'text')) return
  if (k.name === 'enter') return openMode(i, access)
  if (k.name !== 'text' || i.row.folderIssue) return
  if (access === 'full') return /^v$/i.test(k.text) ? 'read-only' : undefined
  if (/^w$/i.test(k.text)) { p.confirm = i; return 'confirm' }
  if (confirm === i && /^y$/i.test(k.text)) return 'workspace-write'
}

function resumeProblem(status, kind) {
  switch (status) {
    case resumeError.missing: return t('Original folder missing · Restore it, then press Enter')
    case resumeError.inaccessible: return t('Cannot access the original folder · Check its path and permissions')
    case resumeError.busy: return t('Codex is open elsewhere · Space to view the original session')
    case resumeError.archived: return t('Archived session · Space to preview')
    case resumeError.wrongDevice: return t('SSH reached a different device · Check the SSH alias')
    case resumeError.relayBusy: return t('Relay in use · Disconnect the other terminal first')
    case resumeError.shut: return t('The other computer closed the connection · It may let no one in now')
    case 20: return t('Session unavailable · R to refresh')
    case 21: return t('Write access disabled on the other device')
    case 22: return t('Could not connect · Check SSH')
    case 23: return t('Check {client} and Python 3 on the other device', { client: clientName(kind) })
    case 0: return null
    default: return t('Terminal disconnected · Enter to reconnect')
  }
}

function sessionHint(st, item, peek) {
  if (!item) return ''
  const space = peek ? t('Space close preview') : t('Space preview')
  if (item.local?.held && st.sessionAccess !== 'full') return t('Enter follows the original session read-only')
  if (projectReadOnly(item)) return [t('Enter to chat · Files read-only · Folder removed, branch may differ'), space].join(' · ')
  if (item.row?.folderIssue && resumable(item)) return [resumeProblem(resumeError[item.row.folderIssue]), space].join(' · ')
  if (st.sessionAccess === 'full' && (item.local || resumable(item))) return [t('Enter Full Access'), space, t('V read-only')].join(' · ')
  if (item.row) return resumable(item) ? [item.info.local ? t('Enter open chat') : t('Enter read the chat'), space, t('? ask it'), item.info.local ? t('W request writes') : t('D give it work') + ' · ' + t('W go in and type')].join(' · ') : space
  if (item.local) return t('Enter goes on in it, in {client} · f from a copy of it', { client: clientName(item.local.kind) }) + ' · ' + (item.local.shared ? t('s stops showing it in #{group}', { group: item.local.shared }) : t('s shows it in a group'))
  const x = item.team
  if (!x.groupId) return t('it runs on {device}: a line reaches it from here once a group shows it', { device: x.device || t('another computer') }) + ' · ' + t('s shows it in a group')
  if (x.owner === st.me && !x.online) return t('@{agent} is offline. Space to preview, Enter to retry.', { agent: x.agent })
  const target = { group: x.group, agent: x.agent }
  return sessionDM(st, x) ? t('Enter #{group} · d DM @{agent}', target)
    : t('Enter goes to #{group}, with @{agent} begun on the line', target)
}
export function sessionDM(st, x) {
  if (!x?.groupId || !x.online || x.owner !== st.me) return
  const space = st.spaces.find(s => s.login === x.space)
  const agent = space?.agents?.find(a => a.name === x.agent && a.owner === st.me)
  if (agent) return { kind: 'dm', login: agent.name, space: x.space, agent }
}
export async function sessionDestination(st, x, dm, read = get) {
  const group = groupsOf(st).find(g => g.space === x.space && g.id === x.groupId)
  if (!group) return
  const mine = x.owner === st.me
  const query = mine ? `?target=${x.id}&via=${dm ? 'dm' : 'group'}` : ''
  const { sessions, targetMatches } = await read(`/api/spaces/${enc(x.space)}/groups/${x.groupId}/sessions${query}`)
  const current = sessions?.find(s => s.id === x.id && s.agent === x.agent && s.owner === x.owner && (!x.hash || s.hash === x.hash))
  if (!current || (mine && !current.online)) return
  // the agent has several sessions there, and a line to it reaches the one last at work: not this one, or (a site that
  // does not say which) it cannot be told
  if (targetMatches === false || (mine && targetMatches == null && sessions.some(s => s.agent === x.agent && s.id !== x.id))) return { kind: 'another' }
  return dm ? sessionDM(st, x) : group
}
/** Where Tab goes in the list: the first row of the next group, round to the top after the last. */
export function nextGroup(p) {
  if (p.scope) {
    const item = p.items[p.index]
    if (!item || item.info.total === p.items.length) return p.index
    return (item.info.start + item.info.total) % p.items.length
  }
  const at = p.items.findIndex((i, n) => n > p.index && groupOf(i) !== groupOf(p.items[p.index]))
  return at < 0 ? 0 : at
}
/** The list /sessions opens: {kind: 'sessions', items: [{local, n} | {team, mine?}], index, peek}, in three groups:
 * this computer's, one's own on one's other computers (`mine`: the same repository, as their listeners report them),
 * the team's. One of this computer that the site also knows is told once, here; one's own that a group shows, once,
 * among one's own. */
export function sessionsPicker(st, team = [], mine = [], query = '') {
  const list = st.project?.sessions || [], here = x => list.some(s => s.hash === x.hash)
  const own = mine.filter(x => !here(x))
  const items = [...list.map((s, i) => ({ local: s, n: i + 1 })), ...own.map(x => ({ team: x, mine: true })),
    ...team.filter(x => !here(x) && !own.some(o => o.id === x.id)).map(x => ({ team: x }))]
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const matches = ({ local, team: x }) => {
    const fields = local ? [local.title, local.branch, local.where, local.kind, clientName(local.kind)]
      : [x.label, x.device, x.branch, x.client, clientName(x.client), '@' + x.agent, x.group && '#' + x.group]
    const text = fields.filter(Boolean).join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  }
  return { kind: 'sessions', from: 0, index: 0, peek: null, query, items: words.length ? items.filter(matches) : items }
}
/** A text as at most `rows` rows of `cols` columns, by the columns it takes; `…` where it was cut. */
function wrap(text, cols, rows) {
  const out = [], chars = [...String(text)]
  let line = '', w = 0
  for (const [n, ch] of chars.entries()) {
    const cw = charWidth(ch.codePointAt(0))
    if (w + cw > cols) { if (out.length === rows - 1) return [...out, fit(line + chars.slice(n, n + cols).join(''), cols)]; out.push(line); line = ''; w = 0 }
    line += ch; w += cw
  }
  return [...out, line]
}
/** What Space shows under the list, as rows: the session's title, then its last turns, each line of them two rows at
 * most; or what is known of it where its turns cannot be read. The newest stay when there is no room for all. */
function peekRows(st, peek, w, most) {
  const said = (mark, who, text) => { const lead = `  ${mark} ${who}  `, pad = ' '.repeat(Math.min(width(lead), 16)); return wrap(plainly(text), Math.max(16, w - width(lead)), 2).map((r, n) => (n ? pad : lead) + r) }
  const body = peek.turns.flatMap(x => [...(x.user ? said(lagoon('●'), bold(peek.person), x.user) : []), ...(x.said ? said(dim('◆'), peek.agent, x.said) : [])])
  for (const n of peek.notes) body.push(dim('  ' + n))
  if (!body.length) body.push(dim('  ' + t('nothing was said in it yet')))
  return [`${dim('──')} ${bold(peek.title)} ${dim('─'.repeat(8))}`, ...body.slice(-Math.max(1, most - 1))].map(r => fit(r, w))
}
export function inventoryPicker(scope, local, remote = [], query = '', device = computer(), previous, filter = previous?.filter) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const items = [], devices = [], showSubagents = !!previous?.showSubagents
  let hasSubagents = false
  for (const index of [{ device, rows: local }, ...(scope === 'devices' ? remote : [])]) {
    const groups = new Map(), projects = new Map(), hidden = new Map(), start = items.length
    for (const row of index.rows) {
      if (!projects.has(row.project)) projects.set(row.project, new Set())
      projects.get(row.project).add(row.group)
      if (filter && row.group !== filter.group) continue
      const text = [index.device, row.project, row.title, row.kind, clientName(row.kind), row.branch].join(' ').toLowerCase()
      if (!words.every(word => text.includes(word))) continue
      if (row.subagent) {
        hasSubagents = true
        if (!showSubagents) {
          hidden.set(row.group, (hidden.get(row.group) || 0) + 1)
          continue
        }
      }
      if (!groups.has(row.group)) groups.set(row.group, [])
      groups.get(row.group).push(row)
    }
    const info = { name: index.device, local: index.rows === local, synced: index.synced, live: index.live, online: index.online, key: index.key, pub: index.pub, open: index.open, projects: groups.size, start }
    const ordered = [...groups.values()]
    if (info.local) {
      const current = ordered.findIndex(group => group[0].current)
      if (current > 0) ordered.unshift(...ordered.splice(current, 1))
    }
    for (const group of ordered) {
      const { project, group: id } = group[0], names = projects.get(project)
      const label = names.size > 1 ? project + ' #' + ([...names].sort().indexOf(id) + 1) : project
      for (const row of group)
        items.push({ row, device: index.device, info, label, n: items.length - start + 1, count: group.length, hidden: hidden.get(id), first: group[0] === row })
    }
    info.total = items.length - start
    devices.push(info)
  }
  const old = previous?.items[previous.index]
  let index = 0, top, retained = false
  if (old) {
    const sameDevice = x => x.info.local === old.info.local && x.device === old.device
    const same = x => sameDevice(x) && x.row.group === old.row.group
    const matches = x => same(x) && x.row.kind === old.row.kind && (old.row.key ? x.row.key === old.row.key : old.row.ref ? x.row.ref === old.row.ref :
      x.row.at === old.row.at && x.row.title === old.row.title && x.row.branch === old.row.branch)
    let skip = previous.items.slice(0, previous.index).filter(matches).length
    const match = items.findIndex(x => matches(x) && skip-- === 0)
    retained = match >= 0
    index = retained ? match : items.findIndex(same)
    if (index < 0) index = Math.max(0, items.findIndex(sameDevice))
    const anchor = previous.items[previous.top]
    if (anchor && sameDevice(anchor)) top = items.findIndex(x => sameDevice(x) && x.row.group === anchor.row.group)
  }
  const confirm = retained && previous.confirm === old && resumable(items[index]) && !items[index].row.folderIssue && old.row.cwd === items[index].row.cwd
  return { kind: 'sessions', scope, filter, devices, items, index, top, query, local, remote, device, hasSubagents, showSubagents,
    peek: retained ? previous.peek : null, confirm: confirm ? items[index] : null, problem: retained && old.row.folderIssue === items[index].row.folderIssue && old.row.projectReadOnly === items[index].row.projectReadOnly ? previous.problem : null }
}

export function toggleSubagents(p) {
  return inventoryPicker(p.scope, p.local, p.remote, p.query, p.device, { ...p, showSubagents: !p.showSubagents })
}

function inventoryHeader(p, w, now, access) {
  const info = p.items[p.index]?.info || p.devices[0]
  const selected = lagoon(bold(p.scope === 'devices' ? '[' + info.name + ' ' + info.total + ']' : info.name))
  const tabs = p.devices.map(d => d === info ? selected : dim(d.name + ' ' + d.total)).join('    ')
  const item = p.items[p.index]
  const location = info.local ? t('Local session') : t('Remote session')
  const right = !item ? '' : p.confirm ? t('Confirm write') : p.peek ? t('Previewing') : viewOnly(item) ? t('View only')
    : access === 'full' && !item.row.folderIssue ? (w >= 64 ? location + ' · ' : '') + sand(t('Full Access')) : location
  const room = w - width(right) - 2
  const left = p.scope === 'devices' && width(tabs) <= room ? tabs : selected
  const extra = [p.filter?.label, plain(p.query)].filter(Boolean).join(' · ') || (info.synced ? t('Updated {time}', { time: ago(info.synced, now) }) : t('{n} projects', { n: info.projects }))
  return between(fit(left + (width(left) + width(extra) + 4 <= room ? dim('  · ' + extra) : ''), room), right, w)
}

function sessionWindow(p, room, heading, line) {
  const { items, index } = p
  const same = n => items[n] && items[n].info === items[index].info
  const first = n => p.scope ? items[n].first : !n || groupOf(items[n]) !== groupOf(items[n - 1])
  if (room < 2) return [line(items[index], true)]
  let top = index, used = 2
  while (top !== p.top && same(top - 1) && used + 1 + Number(first(top)) <= room) {
    used += 1 + Number(first(top))
    top--
  }
  const out = []
  for (let n = top; same(n); n++) {
    const header = n === top || first(n)
    if (out.length + 1 + Number(header) > room) break
    if (header) out.push(heading(items[n]))
    out.push(line(items[n], n === index))
  }
  return out
}

function inventoryRows(p, w, now, room, access) {
  const out = room > 1 ? [inventoryHeader(p, w, now, access)] : []
  if (!p.items.length) return [...out, t('No sessions match this view.')]
  const heading = i => {
    const mark = i.info.local && i.row.current ? t(' (current project)') : ''
    const name = mark ? lagoon(bold(fit(i.label, Math.max(1, w - width(mark))) + mark)) : bold(i.label)
    const detail = dim('  ' + t(i.count === 1 ? '1 session' : '{n} sessions', { n: i.count }) +
      (i.hidden ? ' · ' + t(i.hidden === 1 ? '1 subagent hidden' : '{n} subagents hidden', { n: i.hidden }) : ''))
    return mark && width(name + detail) > w ? name : name + detail
  }
  const line = (i, on) => {
    const s = i.row, stale = offline(i.info, now)
    const [ink, status] = stale ? [dim, t('offline')] : viewOnly(i) ? [dim, t('View only')] : standOf(s)
    const number = String(i.n).padStart(String(i.info.total).length)
    const prefix = (on ? lagoon('› ') : '  ') + dim(number) + ' ' + ink('◆') + (w >= 45 ? ' ' + ink(padTo(status, lang() === 'zh' ? 6 : 9)) : '') + '  '
    // in columns where there is room: the eye goes down the times, or the clients, without reading each line
    const detail = w >= 100 ? [padTo(clientName(s.kind), 11), padTo(ago(s.at, now), 9), s.archived ? t('Archived') : '', s.branch].filter(Boolean).join('  ').trimEnd()
      : [clientName(s.kind), s.archived ? t('Archived') : '', ago(s.at, now), s.branch].filter(Boolean).join(' · ')
    const span = Math.max(5, Math.floor((w - width(prefix)) * 0.58))
    const title = (s.subagent ? '[' + t('Subagent') + '] ' : '') + (s.title || t('Untitled session'))
    const text = padTo(fit(title, span), span)
    return prefix + (on ? lagoon(bold(text)) : text) + dim('  ' + detail)
  }
  return [...out, ...sessionWindow(p, room - out.length, heading, line)]
}

function projectRows(st, p, w, now, room) {
  const { items } = p
  if (p.query && !items.length) return [dim(t('No matching sessions.'))]
  const restOf = i => (i.local ? [clientName(i.local.kind), i.local.held ? t('open elsewhere') : '', i.local.branch && cut(i.local.branch, 28), i.local.where && !(i.local.branch || '').includes(i.local.where) ? cut(i.local.where, 20) : '', ago(i.local.at, now), i.local.shared ? t('seen in #{group}', { group: i.local.shared }) : '']
    : [i.mine ? i.team.device || t('another computer') : i.team.agent + (i.team.owner ? ' ' + called(st, i.team.owner) : ''), clientName(i.team.client), i.team.branch && cut(i.team.branch, 28), i.team.group && '#' + i.team.group, i.team.last_active_at ? ago(i.team.last_active_at, now) : '']).filter(Boolean).join(' · ')
  const titleOf = i => (i.local ? i.local.title : i.team.label) || '…'
  const state = Math.max(0, ...items.map(i => width(standOf(i.local || i.team)[1])))
  const lead = 9 + state, rest = Math.min(Math.max(0, ...items.map(i => width(restOf(i)))), Math.floor(w * 0.45))
  const title = Math.max(12, Math.min(Math.max(0, ...items.map(i => width(titleOf(i)))), w - lead - rest - 2))
  const here = bold(t('On this computer')) + (st.project ? dim('  ' + plain(st.project.name)) : '')
  const out = []
  if (!p.query && !items.some(i => i.local) && (!items.length || (p.index === 0 && room >= 4)))
    out.push(here, dim('  ' + t('No session of Claude Code or Codex has worked in this folder in the last two weeks.')))
  if (!items.length) return out
  const heading = i => i.local ? here : bold(i.mine ? t('On your other computers') : t('In the team'))
  const line = (i, on) => {
    const [ink, word] = standOf(i.local || i.team)
    const name = padTo(fit(titleOf(i), title), title)
    return (on ? lagoon('› ') : '  ') + dim(i.local ? String(i.n).padStart(2) : '  ') + ' ' + ink('◆') + ' ' + ink(padTo(word, state)) + '  ' + (on ? lagoon(bold(name)) : name) + '  ' + dim(restOf(i))
  }
  return [...out, ...sessionWindow(p, room - out.length, heading, line)]
}

function sessionScreen(st, p, w, now) {
  const high = st.rows || 24, item = p.items[p.index]
  const count = item?.info ? item.n + ' / ' + item.info.total : (item ? p.index + 1 : 0) + ' / ' + p.items.length
  const devices = p.scope === 'devices'
  const keys = devices ? t('↑↓ sessions · ←→ projects · Tab devices · R refresh · Esc close')
    : p.scope ? t('↑↓ sessions · ←→ projects · R refresh · Esc close') : t('↑↓ choose · Tab next group · Space preview · Esc close')
  const compact = devices ? '↑↓ ←→ Tab R Esc' : p.scope ? '↑↓ ←→ R Esc' : '↑↓ Tab Space Esc'
  const nav = between(width(keys) + width(count) + 2 <= w ? keys : compact, count, w)
  const action = p.confirm ? t('Y confirm write to {project} on {device} this time · Esc cancel', { project: item.label, device: item.device })
    : p.problem || sessionHint(st, item, p.peek) || t('Esc closes the list')
  const toggle = p.hasSubagents && !p.confirm ? t(p.showSubagents ? 'A hide subagents' : 'A show subagents') : ''
  const hint = toggle && width(action) + width(toggle) + 2 <= w ? between(action, dim(toggle), w) : action
  const foot = [dim('─'.repeat(w)), p.problem ? sand(action) : hint, dim(nav)]
  // nothing of another computer here is mostly another account signed in there: whose list this is, and how one gets on it
  if (devices && high >= 12 && !p.query && p.devices.length === 1 && st.computers?.length === 0)
    foot.unshift(fit(sand(t('Only this computer is on @{me}’s account.', { me: st.me })) + dim(' ' + t('Run shoal on another and sign in as @{me} there, and it shows here.', { me: st.me })), w))
  const hints = high >= 7 ? foot : high >= 5 ? foot.slice(1) : high >= 3 ? [dim(nav)] : []
  const room = high - hints.length
  const peek = p.peek && room >= 5 ? peekRows(st, p.peek, w, Math.floor(room / 2)) : []
  const size = room - peek.length
  const body = p.scope ? inventoryRows(p, w, now, size, st.sessionAccess) : projectRows(st, p, w, now, size)
  const lines = [...body.slice(0, size), ...peek]
  while (lines.length < room) lines.push('')
  lines.push(...hints)
  return { lines: lines.map(l => fit(l, w)), over: 0, row: Math.max(0, high - 2), column: 0 }
}
/**
 * One's own sessions in this repository on one's other computers, as their listeners report them to the site: asked by
 * the hash of the repository's owner/name (project.id), so no path is sent. Not the ones this computer's own listener
 * reports. In the shape of a team's row, so that the list draws and opens them alike; `group` is empty where no group
 * shows the session, and then no line reaches it from here. One is called by its title, which the site keeps for its
 * person alone; one an older listener reported has none, and goes by its branch.
 */
async function ownSessions(st) {
  if (!st.project?.id) return []
  const r = await get(`/api/team-sessions/mine?repo=${st.project.id}`).catch(() => null), device = deviceName()
  return (r?.sessions || []).filter(x => x.device !== device).map(x => ({ id: x.id, hash: x.hash, agent: plain(x.agent), client: plain(x.client || ''),
    label: plain(x.title || x.branch || x.label || ''), branch: x.title && x.branch ? plain(x.branch) : '', state: x.state, online: !!x.online, owner: st.me, device: plain(x.device || ''),
    last_active_at: x.last_active_at, space: x.space, group: x.group ? plain(x.group.name || '') : '', groupId: x.group?.id ?? null }))
}
/** The group `/share` names, in the reader's words: #name (the conversation open now, where none is named). */
export function groupNamed(st, words) {
  const name = String(words || '').trim().replace(/^#/, '').toLowerCase()
  if (!name) return st.cur?.kind === 'group' ? groupsOf(st).find(g => sameTalk(g, st.cur)) : null
  const all = groupsOf(st).filter(g => g.name.toLowerCase() === name)
  return all.find(g => g.space === st.cur?.space) || all[0] || null
}
/** The sessions the team shows in its groups: each group's own list, once each, with the group it is seen in. */
async function teamSessions(st) {
  const out = [], seen = new Set()
  await Promise.all(st.spaces.flatMap(s => (s.groups || []).slice(0, 8).map(async g => {
    const r = await get(`/api/spaces/${enc(s.login)}/groups/${g.id}/sessions`).catch(() => null)
    for (const x of r?.sessions || []) if (!seen.has(x.id) && seen.add(x.id))
      out.push({ ...x, agent: plain(x.agent), label: plain(x.label || ''), branch: x.branch ? plain(x.branch) : '', client: plain(x.client || ''), owner: plain(x.owner || ''), online: !!x.online, space: s.login, group: g.name, groupId: g.id })
  })))
  return out.sort((a, b) => (b.state === 'working') - (a.state === 'working') || (b.last_active_at || 0) - (a.last_active_at || 0))
}

// ---- work handed to an agent by name: how it stands with each, from the group's own record of it ----------------------
// Only agents the line names are told of: a line also reaches others, who were asked for nothing.
const stateOf = d => (d.completed_at ? 'done' : d.listener_failed_at ? 'failed' : d.waiting ? 'asks' : d.replied ? 'done' : d.started_at ? 'working' : d.received_at ? 'got' : d.before_listener ? 'late' : 'queued')
const handedTo = m => (m.deliveries || []).filter(d => new RegExp(`(^|[^\\w@])@${String(d.name).replace(/[^\w-]/g, '')}(?![\\w/-])`, 'i').test(String(m.text ?? '')))
  .map(d => ({ name: plain(d.name), state: stateOf(d), why: d.listener_error ? String(d.listener_error) : '', at: d.started_at || d.received_at || new Date(m.created_at).getTime() }))
const whyNot = to => (to.state === 'late' ? t('it was not listening yet when this was sent')
  : { auth: t('its client is signed out'), model: t('its model is unavailable'), timeout: t('it ran out of time'), stopped: t('work is paused in this space'), interrupted: t('it was interrupted'),
      project: t('its folder is not this group’s project'), unpublished: t('it left changes that were not pushed') }[to.why] || t('its client stopped with an error'))
const stuck = (st, m) => (m.by === st.me && !m.personal_owner ? (m.to || []).filter(x => (x.state === 'failed' || x.state === 'late') && !st.resent?.has(m.id + ' ' + x.name)) : [])
/** Under a line of the reader's: who did not take the work, why, and what sends it again. */
export const stuckLines = (st, m) => stuck(st, m).map(x => `        ${red('!')} ${t('{agent} did not take this: {why}', { agent: called(st, x.name), why: whyNot(x) })}  ${lagoon('/retry ' + m.id)}${other(st, x.name) ? dim(' · ' + t('or to {agent}:', { agent: called(st, other(st, x.name)) }) + ' ') + lagoon(`/handoff @${other(st, x.name)} ${m.id}`) : ''}`)
/** Who could take work in place of `name`: an agent of this space that is up and has the most of its plan left. */
const LEFT = { plenty: 3, some: 2, little: 0 }
function other(st, name) {
  const agents = st.spaces.find(s => s.login === st.cur?.space)?.agents || []
  return agents.filter(a => a.online && a.name !== name && (LEFT[a.quota?.left] ?? 1)).sort((a, b) => (LEFT[b.quota?.left] ?? 1) - (LEFT[a.quota?.left] ?? 1) || (a.state === 'busy') - (b.state === 'busy'))[0]?.name
}
/** What is left of each agent's plan: the reader's own with every window, how much is used and left and when it starts
 * again, and the computer it is on; a teammate's in three bands, which is all the site tells of them. */
export function usageLines(st, now = Date.now()) {
  const all = [...new Map(st.spaces.flatMap(s => s.agents || []).map(a => [a.name, a])).values()], mine = all.filter(a => a.owner === st.me), theirs = all.filter(a => a.owner !== st.me)
  if (!all.length) return [dim(t('There is no agent in your spaces yet.'))]
  const pad = Math.max(...all.map(a => width(tagOf(st, a.name)))) + 2
  const when = at => (at ? t('starts again {time}', { time: clock(at, now) }) : '')
  const bar = left => { const n = Math.round(Math.min(100, Math.max(0, left)) / 10), ink = left < 15 ? red : left < 50 ? sand : green; return ink('█'.repeat(n)) + dim('░'.repeat(10 - n)) }
  const head = (a, more) => `  ${a.online ? green('◆') : dim('○')} ${padTo(tagOf(st, a.name), pad)}${more}`
  const told = a => dim(' · ' + t('as of {ago}', { ago: ago(a.quota.reported_at, now) }))
  const out = []
  if (mine.length) {
    out.push(bold(t('Your agents')))
    for (const a of mine) {
      const windows = (a.quota?.windows || []).filter(w => !w.resets_at || w.resets_at > now)
      if (!windows.length) { out.push(head(a, dim(t('nothing reported: it is, while its listener or a session of it runs')))); continue }
      out.push(head(a, [a.quota.plan && plain(a.quota.plan), a.device && plain(a.device)].filter(Boolean).join(dim(' · ')) + told(a)))
      for (const w of windows) out.push(`      ${padTo(plain(w.name).replace(/^week\b/, () => t('week')), 12)}${bar(100 - w.used)}  ${t('{left}% left, {used}% used', { left: 100 - w.used, used: w.used })}${w.resets_at ? dim('  ' + when(w.resets_at)) : ''}`)
    }
  }
  if (theirs.length) {
    out.push(bold(t('Teammates’ agents')) + dim('  ' + t('how much is left, in three steps: the numbers are for their own person')))
    for (const a of theirs) out.push(head(a, a.quota ? { plenty: green, some: sand, little: red }[a.quota.left](quotaLine({ quota: { left: a.quota.left } })) + told(a) : dim(t('nothing reported'))))
  }
  return out
}
/** The row that says what is under way of what the reader handed out in this group, or '': who has it, and since when. */
export function workRow(st, now = Date.now()) {
  if (st.cur?.kind !== 'group') return ''
  const open = (st.cur.handed || []).filter(m => m.by === st.me).flatMap(m => m.to).filter(x => ['asks', 'working', 'got', 'queued'].includes(x.state) && now - x.at < 3600_000)
  if (!open.length) return ''
  const up = new Set(st.spaces.flatMap(s => s.agents || []).filter(a => a.online).map(a => a.name))
  const one = x => (x.state === 'asks' ? `${sand('◆')} ${called(st, x.name)} ${sand(t('asks you something: /reply'))}`
    : x.state === 'working' ? `${green(now - x.at > 0 && up.has(x.name) ? turning(now) : '◆')} ${called(st, x.name)} ${dim(t('at work since {time}', { time: clock(x.at, now) }))}`
    : x.state === 'got' ? `${green('◆')} ${called(st, x.name)} ${dim(t('has it, not started'))}`
    : `${dim('◆')} ${called(st, x.name)} ${dim(up.has(x.name) ? t('waiting for it to take this') : t('is offline: it takes this when it is back'))}`)
  return open.slice(-3).map(one).join(dim(' · ')) + (open.length > 3 ? dim(' · ' + t('+{n} more', { n: open.length - 3 })) : '')
}

/** What an answer answers: `↳ name: how their line began` where that line was read here, its number where it was not. */
const under = (st, id) => { const p = st.lines?.get(id); return p ? ` ↳ ${called(st, p.personal_owner || p.by)}${p.personal_owner ? '/ai' : ''}: ${cut(String(p.text || '').split('\n')[0] || '…', 16)}` : ` → #${id}` }
/** One message, as rows: when, who (their mark and name), and what they said, with the reader's own name lit. */
/** Says at the start of a line how far in its rows after the first stand (what is said stands under itself). It is for
 * `laid` alone, never written to a terminal. */
const HANG = n => (n ? `\0${n}\0` : '')
const laid = (line, cols) => { const m = /^\0(\d+)\0/.exec(line); return m ? flow(line.slice(m[0].length), cols - 1, Number(m[1])) : rowsOf(line, cols) }
/** A message as `print` takes it: every row of it after the first stands under its words. */
const said = (st, m) => messageLines(st, m).map(l => { const n = /^\0(\d+)\0/.exec(l); return HANG(8 + Number(n?.[1] || 0)) + (n ? l.slice(n[0].length) : l) })
export function messageLines(st, m, now = Date.now()) {
  const mine = m.by === st.me && !m.personal_owner, who = everyone(st).find(t => t.login === m.by)
  // a Personal Agent's line carries an agent's mark, also where it is filed under its person's name
  const mark = mine ? lagoon('●') : m.personal_owner && who?.person ? dim('◆') : who ? markOf(who) : m.agent ? dim('◆') : dim('●')
  const name = m.personal_owner ? `${called(st, m.personal_owner)}/ai` : called(st, m.by)
  const label = (mine ? lagoon : m.agent ? x => x : bold)(name) + (m.personal_owner && m.personal_owner !== st.me ? dim(' ' + t('for @{owner}', { owner: m.personal_owner })) : '')
  const mention = new RegExp(`(^|[^\\w@])(@${st.me})(?![\\w\\/-])`, 'gi')
  const words = rich(m.text, { also: s => s.replace(mention, (_, a, b) => a + lagoon(b)), cols: (st.cols || 100) - 10 })
  if (words[0].block) words.unshift({ text: '', hang: 0 })
  const [first, ...rest] = words
  const files = (m.files || []).map(f => dim(`    ↳ ${t('file {name}', { name: f.name })}${f.url ? '  ' + (f.url.startsWith('/') ? site() + f.url : f.url) : ''}`))
  // under a Personal Agent's answer: what it stands on (a note and when it was saved, or the work records)
  const from = m.personal_owner && sourceOf(m.source, now)
  return [`${dim(clock(m.created_at, now))} ${mark} ${label}${m.reply_to ? dim(under(st, m.reply_to)) : ''}  ${first.text}`, ...rest.map(r => HANG(r.hang) + '        ' + r.text), ...(from ? [dim(`        ↳ ${from}`)] : []),
    // the team files it names: one line each, with what reads them here
    ...(m.personal_owner ? m.cited || [] : []).map(n => dim(`        ↳ ${t('team file {name}', { name: n })}`) + `  ${lagoon('/files ' + n)}`), ...files, ...stuckLines(st, m)]
}

export function help(me = 'you') {
  // the commands from the table, as the list under `/` shows them, their other names after
  const all = commands(), pad = Math.max(...all.map(c => width(usage(c)))) + 3
  return [
    `${bold(t('Where you are'))}  ${t('the status bar names the conversation; what you type goes there')}`,
    `  ${lagoon('#')}        ${t('pick a group (those with something new first)')}          ${lagoon('@')}   ${t('pick a person or an agent')}`,
    '  ' + t('{a} alone goes to them · {b} in a group asks them there, in front of everyone', { a: lagoon(t('@name')), b: lagoon(t('@name words')) }),
    '  ' + t('@ada is the person (her Personal Agent answers while she is away) · @ada/ai asks it outright · @ada-claude is an agent: work for it'),
    '  ' + t('{a} is your own Personal Agent: ask it in private what the records say you did', { a: lagoon(`@${me}/ai`) }),
    '  ' + t('Tab      the next conversation with something new    Ctrl+K  jump to any    Esc  back to the one before'),
    '  ' + t('↑ ↓      the lines you sent before, newest first'),
    '  ' + t('?        the keys, on an empty line    Ctrl+R  search what you sent before'),
    '  ' + t('Ctrl+J, Option+Enter or \\ then Enter      a new line in what you write; Enter sends all of it'),
    `${bold(t('Commands'))}  ${dim(t('/ alone lists them: type to narrow, ↑↓ to choose, Tab to complete'))}`,
    ...all.map(c => `  ${padTo(usage(c), pad)}${c.about}${c.also?.length ? dim(' · ' + c.also.map(a => '/' + a).join(' ')) : ''}`),
    '  ' + t('drag a file onto the terminal to attach it: Enter sends it with the line, ⌫ on an empty line takes it off'),
    `${bold(t('This computer'))}  ${t('your other computers see project names, titles, branches and what a session is doing; what was said is read when you open or search it')}`,
    ...[['shoal devices deny', t('stops them from opening sessions')], ['shoal devices off', t('takes this computer off their list')], ['shoal standby TEAM off', t('stops the automatic replies in a team')]].map(([c, what]) => `  ${padTo(lagoon(c), pad)}${what}`),
  ]
}

// ---- the site ---------------------------------------------------------------------------------------------------------
const get = async (path, timeout = 15_000) => (await call('GET', path, { timeout })).data
const post = async (path, body, timeout = 30_000) => (await call('POST', path, { body, timeout })).data

/** What a session of the reader's agent asks leave for, all of it: nobody allows half a command. */
export const askLines = (st, q) => [`${sand('● ')}${bold(t('{agent} asks leave to run this:', { agent: called(st, q.agent) }))}`, ...q.text.split('\n').map(l => '    ' + l),
  `  ${lagoon('/allow ' + q.id)}${dim(' · ')}${lagoon('/deny ' + q.id)}${dim(' · ' + t('or answer in its own window'))}`]
const askedOf = async () => { const r = await get('/api/desktop/asks'); return { on: !!r.on, asks: (r.asks || []).map(q => ({ id: Number(q.id), agent: plain(q.agent), session: plain(q.session), text: plain(q.text, true), created_at: q.created_at })) } }

/** Read everything the first screen and the status bar show into the state. */
export async function load(st) {
  const who = await get('/api/desktop/me')
  const spaces = await Promise.all((who.spaces || []).slice(0, 12).map(async s => {
    const at = `/api/spaces/${enc(s.login)}`
    const [w, groups] = await Promise.all([get(`${at}/presence`).catch(() => null), get(`${at}/groups`).catch(() => [])])
    // everything the site hands over that someone else wrote is made plain here, once, before any of it is drawn
    return { login: plain(s.login), role: s.role, people: (w?.people || []).map(p => ({ ...p, login: plain(p.login), name: p.name ? plain(p.name) : null, client: p.client && plain(p.client) })),
      agents: (w?.agents || []).map(a => ({ ...a, name: plain(a.name), display_name: a.display_name ? plain(a.display_name) : null, owner: a.owner && plain(a.owner), client: a.client && plain(a.client) })),
      groups: groups.map(g => ({ id: g.id, name: plain(g.name), latest: g.latest || 0, at: g.at, sender: g.sender && plain(g.sender), preview: g.preview && plainly(g.preview), unread: g.sender !== who.login && Number(g.latest || 0) > readTo(groupKey(s.login, g.id), '@' + who.login) })) }
  }))
  const dms = await mail(st, who.login)
  if (st.cur?.kind === 'group') for (const s of spaces) for (const g of s.groups) if (s.login === st.cur.space && g.id === st.cur.id) g.unread = false
  Object.assign(st, { me: who.login, spaces, invitations: (who.invitations || []).map(i => ({ login: plain(i.login), role: i.role, description: plain(i.description) })), dms, loaded: true })
  return st
}

/** A preview is one short line: the marks of Markdown are taken off it. */
export const plainly = s => plain(String(s).replace(/(^|\n)\s*[-*+] +(?=\S)/g, '$1· ').replace(/\s*\n\s*/g, ' ')).replace(/\*\*([^*]+)\*\*|`([^`]+)`/g, '$1$2').replace(/(^|\s)(?:#{1,6}|```\w*)\s+/g, '$1')
const tidy = m => ({ id: m.id, by: plain(m.by), agent: !!m.agent, text: plain(m.text, true), created_at: m.created_at, reply_to: m.reply_to || null, to: handedTo(m),
  personal_owner: m.personal_owner ? plain(m.personal_owner) : null,
  // what a Personal Agent's answer stands on: {kind, at, quoted} from the site, nothing of the writer's own
  source: m.personal_source?.kind ? { kind: String(m.personal_source.kind), at: Number(m.personal_source.at) || null, quoted: !!m.personal_source.quoted } : null,
  // the team files that answer names by path, as the site found them
  cited: [m.personal_source?.files, m.personal_files].find(Array.isArray)?.map(f => plain(f?.name ?? '')).filter(Boolean) ?? [], files: (m.files || []).map(f => ({ name: plain(f.name), url: f.url ? plain(f.url) : '' })) })
const shape = m => tidy({ id: m.id, by: m.user, agent: m.user_kind === 'agent', text: m.text, created_at: m.created_at, reply_to: m.thread && m.thread !== m.id ? m.thread : null, files: m.files })
/** Who wrote to the reader and has not been read yet, as {login: {preview, at}}: the last thing each of them said. Asked
 * for on its own every few seconds (the spaces are read less often), so that a line to the reader shows soon. */
export async function mail(st, me = st.me) {
  const dms = {}
  for (const c of await get('/channels/api/channels').catch(() => [])) {
    const login = String(c.name).replace(/^@/, '').toLowerCase()
    if (c.kind !== 'dm' || !c.unread || (st.cur?.kind === 'dm' && st.cur.login.toLowerCase() === login)) continue
    const had = st.dms[login]
    const said = (await lines({ kind: 'dm', login }).catch(() => [])).filter(m => m.by.toLowerCase() !== me.toLowerCase()).at(-1)
    dms[login] = said ? { preview: said.text.split('\n')[0] || (said.files.length ? '↳ ' + said.files[0].name : ''), at: new Date(said.created_at).getTime() || undefined } : had && had !== true ? had : {}
  }
  return dms
}
/** The lines of a conversation: its last ones, those after `after`, or those before `before`. */
/** What a search found, the newest first: numbered, so that /find 2 goes there; the words looked for are lit. */
export function foundLines(st, hits, words, now = Date.now()) {
  const lit = new RegExp(words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi'), many = st.spaces.length > 1
  return hits.map((h, i) => `  ${lagoon(String(i + 1).padStart(2))} ${dim(clock(h.created_at, now))} ${titleOf(st, h.to)}${many && h.to.space ? dim(' · ' + h.to.space) : ''} ${bold(called(st, h.by))}  ${h.text.replace(lit, x => lagoon(x))}`)
}
/** Lines that hold every word: of each space's groups, and of the reader's direct conversations. */
async function search(st, words) {
  const q = '?q=' + enc(words.join(' ')), some = []
  const parts = [...st.spaces.map(async s => (await get(`/api/spaces/${enc(s.login)}/search${q}`)).messages.map(m => ({ id: Number(m.id), by: plain(m.by), text: plain(m.text), created_at: Number(m.created_at),
    to: groupsOf(st).find(g => g.space === s.login && g.id === Number(m.group)) || { kind: 'group', space: s.login, id: Number(m.group), name: plain(m.room) } }))),
  (async () => (await get(`/channels/api/search${q}`)).filter(m => String(m.channel).startsWith('@') && m.text).map(m => ({ id: Number(m.id), by: plain(m.user), text: cut(plain(m.text), 200), created_at: Date.parse(m.created_at),
    to: everyone(st).find(x => x.login === plain(m.channel).slice(1)) || { kind: 'dm', login: plain(m.channel).slice(1) } })))()]
  for (const r of await Promise.allSettled(parts)) if (r.status === 'fulfilled') some.push(...r.value); else if (signedOut(r.reason)) throw r.reason; else some.failed = r.reason
  return some
}
export async function lines(to, { after, before } = {}) {
  if (to.kind === 'pa') {
    if (before) return []
    const at = `/api/spaces/${enc(to.space)}/personal/${enc(to.login)}/questions`
    let list
    try { list = await get(at) } catch (e) { if (e instanceof SiteError && (e.status === 404 || e.status === 409)) return []; throw e }
    const out = []
    to.thinking = false
    for (let q of list) {
      // asking for one that is still open is also what lets the site answer one's own from the records, once nobody took it up
      if (q.state === 'thinking') q = await get(`${at}/${q.id}`).catch(() => q)
      if (q.state === 'thinking') { to.thinking = true; to.thinkingSince = Number(q.asked_at) || Date.parse(q.asked_at) || Date.now() }
      out.push(tidy({ id: q.id * 3 - 2, by: to.me, text: meetLine(q.question) ?? q.question, created_at: q.asked_at }))
      if (q.state === 'with_person') out.push(tidy({ id: q.id * 3 - 1, by: to.login, agent: true, personal_owner: to.login, text: t('handed on to @{owner}: their answer will show here', { owner: to.login }), created_at: q.asked_at }))
      if (q.answer) out.push(tidy({ id: q.id * 3, by: to.login, agent: q.state === 'answered', personal_owner: q.state === 'answered' ? to.login : null, personal_source: q.state === 'answered' ? q.source : null, personal_files: q.state === 'answered' ? q.files : [], text: q.answer, created_at: q.asked_at }))
    }
    return out.filter(m => !after || m.id > after)
  }
  if (to.kind === 'group') {
    const feed = await get(`/api/spaces/${enc(to.space)}/groups/${to.id}/messages${before ? '?before=' + before : ''}`)
    // the whole page is kept on the conversation too: how the work in it stands changes under lines already read
    const all = (feed.messages || []).map(tidy)
    if (!before) to.handed = all.filter(m => m.to.length)
    return all.filter(m => !after || m.id > after)
  }
  const q = new URLSearchParams({ limit: '50', ...(before ? { before } : {}), ...(after ? { after } : {}) })
  let list
  try { list = await get(`/channels/api/channels/${enc('@' + to.login)}/messages?${q}`) } catch (e) { if (e instanceof SiteError && e.status === 404) return []; throw e }
  return list.map(shape).sort((a, b) => a.id - b.id)
}
export const say = async (to, text, under, more) => (to.kind === 'pa' ? await post(`/api/spaces/${enc(to.space)}/personal/${enc(to.login)}/questions`, { text }, 60_000)
  : to.kind === 'group' ? tidy(await post(`/api/spaces/${enc(to.space)}/groups/${to.id}/messages`, { text, ...(under ? { reply_to: under.id } : {}), ...more }, 120_000))
  // a direct conversation's answers hang under the line that began them
  : shape(await post(`/channels/api/channels/${enc('@' + to.login)}/messages`, { text, ...(under ? { thread: under.reply_to || under.id } : {}) }, 120_000)))
/** A space's team files as rows to print: a folder's folders and files, or a text file's first lines. What a file holds
 * is someone else's words: it is made plain like a message. */
export async function filesLines(space, path = '', rows = 40) {
  const at = `/api/spaces/${enc(space)}/team-files`, want = path.replace(/^\/+|\/+$/g, '')
  const kb = n => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)
  const missing = e => e instanceof SiteError && e.status === 404
  if (want && !path.endsWith('/')) {
    let f
    try { f = await get(`${at}?${new URLSearchParams({ name: want })}`) } catch (e) { if (!missing(e)) throw e }
    if (f) {
      const bytes = f.encoding === 'base64' ? Buffer.from(f.content ?? '', 'base64') : Buffer.from(String(f.content ?? '')), text = bytes.toString('utf8')
      const head = `${bold(want)}${dim(` · ${space} · ${kb(bytes.length)}`)}`
      if (bytes.includes(0) || !Buffer.from(text).equals(bytes)) return [head, dim('  ' + t('not text: open it on the site')) + `  ${site()}/spaces/${space}/files`]
      const all = plain(text, true).replace(/\n+$/, '').split('\n')
      return [head, ...all.slice(0, rows).map(l => '  ' + l), ...(all.length > rows ? [dim('  ' + t('… {n} more lines: /open the space on the site for all of it', { n: all.length - rows }))] : [])]
    }
  }
  let lib
  try { lib = await get(`${at}${want ? '?' + new URLSearchParams({ folder: want }) : ''}`) } catch (e) { if (missing(e)) return [dim(t('No file or folder {path} in the team files of {space}.', { path: plain(path), space }))]; throw e }
  const under = n => (want ? n.slice(want.length + 1) : n)
  const folders = (lib.folders || []).map(f => plain(f.name ?? f)).filter(n => !under(n).includes('/'))
  const files = (lib.files || []).map(f => ({ name: plain(f.name ?? f), size: f.size })).filter(f => !under(f.name).includes('/'))
  const pad = Math.max(8, ...folders.map(n => width(under(n)) + 1), ...files.map(f => width(under(f.name)))) + 2
  return [`${bold(t('Team files'))}${dim(` · ${space}${want ? ' · ' + want + '/' : ''}`)}`,
    ...folders.map(n => `  ${lagoon(padTo(under(n) + '/', pad))}`), ...files.map(f => `  ${padTo(under(f.name), pad)}${dim(f.size == null ? '' : kb(f.size))}`),
    folders.length + files.length ? dim('  ' + t('/files <path> reads a file or opens a folder')) : dim('  ' + t('nothing here yet'))]
}
/** What others asked this person's Personal Agent and what it said for them, as rows: each with its number, which is
 * what /answered takes to put one right. */
export function answeredLines(st, list, now = Date.now()) {
  if (!list.length) return [dim(t('Nobody has asked your Personal Agent anything yet.'))]
  const out = [bold(t('What your Personal Agent said for you'))]
  for (const q of list) {
    const where = q.where === 'group' ? `#${plain(q.group || '')}` : t('in private')
    out.push(`  ${lagoon('#' + q.id)} ${dim(clock(q.asked_at, now))} ${bold(called(st, plain(q.asker)))}${q.asker_agent ? dim(` (${plain(q.asker_agent)})`) : ''} ${dim('· ' + where)}  ${meetLine(q.question) ?? plain(q.question, true).split('\n')[0]}`)
    const from = sourceOf(q.source, now)
    if (q.answer) out.push(`      ${dim('◆')} ${st.me}/ai  ${plain(q.answer, true).replace(/\n/g, '\n          ')}`, ...(from ? [dim(`          ↳ ${from}`)] : []))
    else out.push(dim('      ' + (q.state === 'thinking' ? t('thinking…') : q.state === 'answered_by_you' ? t('it had no answer; you answered yourself') : t('it had no answer: handed on to you'))))
    const yours = q.corrected ?? q.yours
    if (yours) out.push(`      ${lagoon('●')} ${t('you')}  ${plain(yours, true).replace(/\n/g, '\n          ')}${q.corrected ? dim('  ' + t('kept as a note')) : ''}`)
  }
  return [...out, dim('  ' + t('/answered <number> <the right answer> puts one right: whoever asked sees it, and it becomes a note of yours'))]
}
/** Keep how far a conversation was read: here for a group (the site keeps none), on the site for a direct one. */
export async function seen(st, to, id) {
  if (to.kind === 'pa') return // a question and its answer are read as they are shown
  if (to.kind === 'group') return markRead(keyOf(to), id, '@' + st.me)
  await post(`/channels/api/channels/${enc('@' + to.login)}/read`, { up_to: id }).catch(() => {})
}

// ---- the terminal -----------------------------------------------------------------------------------------------------
/** Run the shell for the person signed in (person.js). Returns the exit code. */
// what the terminal is asked to tell: a paste as one text, and whether its window is in front
const MODES_ON = '\x1b[?1004h\x1b[?2004h', MOUSE_ON = '\x1b[?1006h\x1b[?1000h', MOUSE_OFF = '\x1b[?1000l\x1b[?1006l', MODES_OFF = '\x1b[?1004l\x1b[?2004l' + MOUSE_OFF
const SESSIONS_ON = '\x1b[?1049h\x1b[?25l\x1b[?1006h\x1b[?1000h', SESSIONS_OFF = '\x1b[?1000l\x1b[?1006l\x1b[?25h\x1b[?1049l'
export async function run(who, { input = process.stdin, output = process.stdout, open, project, start = launch, held = heldElsewhere, agents = claudeAgentsSoon, notes = [], history, cache, suspend, every = 2500, show: showNote = notify } = {}) {
  actAs(who)
  const st = newState(who.login), read = keyReader()
  // the folder this was started in, as a project (shell() gives it; without one there is no such part on the screen)
  // (`agents` asks Claude Code which of its sessions run: project.js; a test gives its own)
  let onHome = false, homeStart = 0
  let running = null // what it said last; asking it again never holds the screen up for more than a moment
  const askRunning = async () => { try { running = await agents() } catch { running = null } return running }
  const sessionsHere = async (ms = 1000) => {
    st.cols = output.columns || 80
    if (!project) return
    await Promise.race([askRunning(), new Promise(r => setTimeout(r, ms))])
    st.project = { ...project, sessions: projectSessions(project, Date.now(), running) }
  }
  st.cols = output.columns || 80
  let drawn = false, over = 0, closed = false, last = 0, showing = 0, polling = Promise.resolve()
  const standins = [] // questions put to an absent person's Personal Agent for a line written to them, not yet settled
  const meets = [] // times being worked out between two Personal Agents (/meet), each at its step
  let agreed = '' // the line /meet put on the input line, as long as it is sent unchanged
  const cols = () => output.columns || 80
  // The foot stands on the window's last rows, however little has been said above it, and what is said runs up to it
  // and then scrolls away under it. Two places are kept apart: where what was said ends (the terminal remembers it,
  // ESC 7 and ESC 8, so no row is counted here) and the foot, written by its row in the window. A list being chosen
  // from is not given rows of its own: it stands over the last rows of what was said, and those are written again
  // from `kept` when it goes (rowsOf breaks them as the terminal did).
  const kept = [], KEEP = 1000
  // what was printed, as it is written now: a line with a hang of its own by its rows, any other as it is, for the terminal to break
  const inked = line => (line[0] === '\0' ? laid(line, cols()).join('\n') : line)
  const replay = () => '\x1b[H\x1b[2J\x1b[3J' + kept.map(r => inked(r) + '\n').join('')
  let screen = null
  const SAVE = '\x1b7', BACK = '\x1b8'
  function under(n) {
    const rows = []
    for (let i = kept.length - 1; i >= 0 && rows.length < n; i--) rows.unshift(...laid(kept[i], cols()))
    return n > 0 ? rows.slice(-n) : []
  }
  // One change of the screen is one write, however many parts it has, and the terminal shows it once it is whole
  // (synchronized output, where it knows it): nothing half drawn is ever seen.
  let frame = null
  const put = text => { if (frame === null) output.write(text); else frame += text }
  function paint(fn) {
    if (frame !== null) return fn()
    frame = ''
    try { fn() } finally { const text = frame; frame = null; if (text) output.write('\x1b[?2026h' + text + '\x1b[?2026l') }
  }
  // Where the foot stands now, row by row: the next one writes only the rows that differ. Null once anything moved it.
  let foot = null
  /** The rows a list stood over, written again from where what was said ends. */
  const uncovered = () => under(over).reverse().map(r => `\x1b[A\r\x1b[2K${r}\x1b[0m`).join('')
  /** Takes the foot off: the cursor is left where what was said ends, with nothing under it. */
  function erase() {
    foot = null
    if (screen) {
      const restore = screen.resized ? replay() : kept.slice(kept.length - screen.added).map(r => inked(r) + '\n').join('')
      screen = null; mouse = false
      return SESSIONS_OFF + restore
    }
    if (!drawn) return ''
    const back = uncovered()
    return BACK + (back ? back + BACK : '') + '\x1b[J'
  }
  let observing, checked = 0, overSsh = []
  const others = otherComputers(get)
  const remotes = () => together(overSsh = peers(undefined, overSsh), st.computers || [])
  function openInventory(scope, query, previous, filter = st.projectFilter) {
    observing ??= observeInventory(askRunning, project?.dir, running)
    checked = Date.now()
    return inventoryPicker(scope, observing.read(checked, true), scope === 'devices' ? remotes() : [], query, computer(), previous, filter)
  }
  function showHome() {
    if (!onHome) homeStart = kept.length
    onHome = true
    if (project) st.catalog = openInventory('devices', '', undefined, null)
    kept.length = homeStart
    draw()
  }
  function pickProject(input) {
    if (!onHome || !st.catalog) st.catalog = openInventory('devices', '', undefined, null)
    const text = '/project ' + input
    st.line = { text, at: text.length }
    st.picker = pickerFor(st)
    draw()
  }
  // The first screen: its rows that lead somewhere and its lanes as last drawn, and where the line's cursor stands.
  let layout = null, cursor = null, mouse = false, titled = '', atHome = false, newsOver = null
  /** What waits and what runs, in the window's (or the tab's) own title: seen from another tab too. */
  function nameWindow() {
    if (!output.isTTY) return
    const news = (st.asks?.length || 0) + fresh(st).length, waits = onHome && layout ? layout.waiting + fresh(st).length : news
    const title = (waits ? '● ' + t(waits === 1 ? '1 waits for you' : '{n} wait for you', { n: waits }) + ' · ' : onHome && layout?.working ? t('{n} at work', { n: layout.working }) + ' · ' : '') + 'shoal'
    if (title !== titled) put((titled ? '' : '\x1b[22;2t') + `\x1b]2;${title}\x07`)
    titled = title
  }
  const moving = () => onHome && !st.picker && !screen && drawn && front !== false && pref('motion') !== false && !process.env.NO_COLOR
  /** The fish go on by a step: only the rows of water are written, and the cursor is put back on the line. */
  function drift() {
    if (closed || !moving() || !layout?.lanes.length || !cursor) return
    if (!swim(st.sea, layout.lanes.map(l => l.fish), layout.lanes[0].wide)) return
    let text = ''
    for (const [n, l] of layout.lanes.entries()) {
      const row = '  ' + water(st.sea, l.fish, l.wide, n)
      if (kept[homeStart + l.line] === row) continue
      kept[homeStart + l.line] = row
      text += `\x1b[${l.line + 1};1H${row}\x1b[K`
    }
    if (text) output.write(`\x1b[?2026h\x1b[?7l${text}\x1b[?7h\x1b[${cursor.row};${cursor.column}H\x1b[?2026l`)
  }
  /** The row of the first screen the reader chose, while it is there. */
  const chosen = () => (onHome && !st.picker && st.chosen && layout?.picks.find(p => p.id === st.chosen)) || null
  // Several keys at once (a key held down, a trackpad's wheel) are taken first and drawn once, at most every few milliseconds.
  let taking = 0, soon = null
  function draw(now = false) {
    if (closed) return
    if (taking > 1 && !now) { soon ??= setTimeout(() => draw(true), 8); return }
    clearTimeout(soon); soon = null
    paint(redraw)
  }
  function redraw() {
    st.home = onHome
    if (!onHome) st.chosen = null
    if (observing && !onHome && !st.picker?.scope && st.picker?.kind !== 'project') { observing.close(); observing = null }
    const high = st.rows = output.rows || 24
    const f = footer(st, cols())
    if (st.picker?.kind === 'sessions') {
      const enter = screen ? '' : erase() + SESSIONS_ON, was = screen?.lines, size = `${cols()}x${high}`
      screen ??= { added: 0, resized: false }
      drawn = false
      const same = was?.length === f.lines.length && screen.size === size
      const rows = same ? f.lines.map((l, i) => (l === was[i] ? '' : `\x1b[${i + 1};1H\x1b[2K${l}`)).join('') : '\x1b[H' + f.lines.map(l => '\x1b[2K' + l).join('\n')
      Object.assign(screen, { lines: f.lines, size })
      if (enter || rows) put(enter + '\x1b[?7l' + rows + '\x1b[?7h')
      return
    }
    if (onHome && !st.picker) {
      st.cols = cols()
      // what has just ended or just come is shown so for a moment: the screen is drawn again when that is over
      const until = homeNews(st)
      clearTimeout(newsOver)
      if (until) newsOver = setTimeout(draw, until + 20)
      layout = homeLayout(st)
      if (st.chosen && !layout.picks.some(p => p.id === st.chosen)) { st.chosen = null; layout = homeLayout(st) }
      st.hint = st.chosen ? layout.picks.find(p => p.id === st.chosen) : null
      const rows = layout.lines
      if (!screen && drawn && rows.length === kept.length - homeStart) {
        // as many rows as before: only those that changed are written, so that nothing flickers under a key
        const text = rows.map((r, i) => (kept[homeStart + i] === r ? '' : `\x1b[${i + 1};1H${r}\x1b[0m\x1b[K`)).join('')
        if (text) { put('\x1b[?7l' + text + '\x1b[?7h'); kept.splice(homeStart, rows.length, ...rows) }
      } else if (screen || rows.length !== kept.length - homeStart || rows.some((r, i) => kept[homeStart + i] !== r)) {
        // the first screen laid out anew over itself is written over, not emptied first
        const itself = !screen && drawn && atHome
        kept.splice(homeStart, kept.length - homeStart, ...rows)
        put(itself ? '\x1b[?7l' + rows.map((r, i) => `\x1b[${i + 1};1H${r}\x1b[0m\x1b[K`).join('') + `\x1b[?7h\x1b[${rows.length + 1};1H\x1b[J` : erase() + '\x1b[2J\x1b[H' + rows.join('\n') + '\n')
        foot = null
        drawn = false
      }
    }
    // a window lower than the foot shows the foot's last rows
    const lines = f.lines.slice(-high), cut = f.lines.length - lines.length, top = high - lines.length + 1
    // the rows that are the foot's own are made room for (what was said scrolls up if it reached them), then the place is kept
    const own = Math.min(high, f.lines.length - f.over) - 1, room = own > 0 ? '\n'.repeat(own) + `\x1b[${own}A` : ''
    const place = `\x1b[${top + f.row - cut};${f.column + 1}H`, size = `${cols()}x${high}`
    atHome = onHome && !st.picker
    // nothing of the foot may wrap: a row scrolled away here would move what the terminal remembers
    if (drawn && foot && foot.own === own && foot.size === size) {
      // only the list above it can have grown or shrunk: what differs is written, and what a shorter list no longer covers
      const less = Math.max(0, top - foot.top), had = i => (less && i < f.over - cut ? null : foot.lines[top + i - foot.top])
      const bare = less ? Array.from({ length: less }, (_, i) => `\x1b[${foot.top + i};1H\x1b[2K`).join('') + BACK + uncovered() + BACK : ''
      const rows = lines.map((l, i) => (l === had(i) ? '' : `\x1b[${top + i};1H\x1b[2K${l}`)).join('')
      if (bare || rows || foot.place !== place) put(bare + (rows ? '\x1b[?7l' + rows + '\x1b[?7h' : '') + place)
    } else put(erase() + room + SAVE + `\x1b[?7l\x1b[${top};1H` + lines.map(l => '\x1b[2K' + l).join('\n') + '\x1b[?7h' + place)
    foot = { top, own, size, lines, place }
    drawn = true; over = Math.max(0, f.over - cut)
    cursor = { row: top + f.row - cut, column: f.column + 1 }
    if (mouse !== onHome) { mouse = onHome; put(mouse ? MOUSE_ON : MOUSE_OFF) }
    nameWindow()
  }
  // What was printed is kept for a second reason: the screen is laid out again when the window changes size. A terminal
  // wraps the rows it holds anew, and the foot is no longer on its last rows, so the screen is emptied and written again
  // (as Ctrl+L does, with the rows).
  let resized
  function print(...rows) {
    if (closed) return
    onHome = false
    const text = rows.flat(2).join('\n'), lines = text.split('\n')
    const off = screen && st.picker?.kind === 'sessions' ? '' : erase()
    kept.push(...lines)
    if (kept.length > KEEP) kept.splice(0, kept.length - KEEP)
    if (screen) { screen.added = Math.min(KEEP, screen.added + lines.length); return }
    paint(() => { put(off + lines.map(l => inked(l) + '\n').join('')); drawn = false; draw(true) })
  }
  function again() {
    if (closed) return
    if (screen) { screen.resized = true; return draw() }
    if (onHome && !st.picker) { kept.length = homeStart; return draw() }
    paint(() => { foot = null; put(replay()); drawn = false; draw(true) })
  }
  const askedAt = new Map() // when each question was put before the reader
  async function askAgain() {
    let r
    try { r = await askedOf() } catch (e) { if (e.status === 404) return; throw e } // a site from before this
    const was = JSON.stringify(st.asks || [])
    st.asksOn = r.on; st.asks = r.asks
    const news = r.asks.filter(q => !askedAt.has(q.id))
    for (const q of news) { askedAt.set(q.id, Date.now()); if (!onHome) print('', askLines(st, q)); tell(t('{agent} asks leave', { agent: called(st, q.agent) }), q.text) }
    if (news.length) output.write('\x07')
    // the first screen has it at the top, chosen already where nothing else is: y or n answers it there
    if (onHome && news.length && !st.chosen && !st.line.text && !st.picker) st.chosen = 'ask ' + news[0].id
    if (was !== JSON.stringify(st.asks)) draw()
  }
  // The terminal goes to the client that owns a session (its own interface, its own keys), and comes back when its person
  // leaves it: this screen is laid out again, with what the project's sessions are by then.
  /** A race is watched on a screen of its own (race-view.js), which has the terminal until its reader leaves it. */
  async function raceHere(text, id = '') {
    const race = await import('./race.js'), { raceLeft } = await import('./race-view.js')
    const cwd = st.project?.dir || process.cwd(), root = race.rootOf(cwd)
    if (!id && text.trim()) {
      print(dim(t('Each gets a copy of the project as it stands…')))
      await new Promise(r => setImmediate(r)) // said before git takes its moment
      try { id = race.start({ ...race.parseRace(text), cwd }).id } catch (e) { return print(red('! ') + refusal(e.message)) }
    }
    id ||= root && race.races(root).find(r => !r.dropped)?.id
    if (!id) return print(dim(t('/race <task>: Claude Code and Codex both do it, each in a copy of the project; add && <check> to have it run on each result')))
    const r = lend([process.execPath, ENTRY, 'race', id], cwd)
    st.races = race.races(root)
    again()
    const left = r?.error ? red('! ') + plain(r.error.message) : dim(raceLeft(race.look(id)))
    if (plain(left)) print(left)
  }
  /** Gives the terminal to another program until it ends. */
  function lend(argv, cwd) {
    output.write(erase() + MODES_OFF); drawn = false; mouse = false
    input.off('data', onData)
    try { input.setRawMode?.(false) } catch {}
    input.pause()
    let r
    try { r = start(argv, cwd) } catch (e) { r = { error: e } }
    try { input.setRawMode?.(true) } catch {}
    input.resume(); input.on('data', onData); output.write(MODES_ON)
    return r
  }
  async function handOver(argv, cwd, kind, remote = false, fromPreview) {
    const client = clientName(kind)
    // how to leave it is said before it takes the screen: each client's own way out, as tried
    const list = st.picker?.scope ? st.picker : null
    if (!list) print(dim(t('Over to {client}: {keys} there brings you back here', { client, keys: kind === 'codex' ? t('/quit or Ctrl+D') : '/exit' })))
    const r = lend(argv, cwd)
    if (fromPreview && r?.status === 42) return fromPreview()
    if (list) {
      if (!remote) {
        list.problem = r?.error || r?.signal || r?.status ? t('Could not resume {client} · Check the session and project folder', { client }) : null
        return draw()
      }
      const there = list.items[list.index]?.info
      list.problem = r?.status !== 22 || !there?.key ? resumeProblem(r?.status, kind)
        : there.open ? t('Could not reach {device} · Check that it is awake and online', { device: there.name }) : t('{device} lets no other computer in yet · Run shoal devices allow on it', { device: there.name })
      return draw()
    }
    await sessionsHere()
    again()
    if (r?.error) print(red('! ') + (r.error.code === 'ENOENT' ? t('{client} is not on this computer (no `{bin}` on the PATH).', { client, bin: kind === 'codex' ? 'codex' : 'claude' }) : plain(r.error.message)))
    else print(dim(t('Back from {client}.', { client })))
  }
  // what the site or a command refused with, in the reader's language where lang.js knows the sentence
  const oops = e => print(red('! ') + refusal(plain(e instanceof SiteError ? (() => { try { return JSON.parse(e.body).message || e.message } catch { return e.message } })() : e?.message || String(e))))
  const signedOut = e => e instanceof SiteError && e.status === 401

  let visits = 0 // the conversation opened last is the one shown, however fast the reader goes from one to the next
  async function show(to, o) { showing++; try { await shown(to, o) } finally { showing-- } }
  async function shown(to, { earlier = false } = {}) {
    // one that was open before, or was read ahead, stands at once as it was; what was said since comes under it
    const visit = visits, kept = !earlier && talks.get(keyOf(to)), had = kept && Date.now() - kept.at < 600_000 && kept.list // after longer than that more may have been said than one page holds
    const list = had || await waiting(titleOf(st, to), () => lines(to, earlier ? { before: st.oldest } : {}))
    if (visit !== visits) return
    if (!earlier) keepTalk(to, list)
    const mark = to.kind === 'group' ? readTo(keyOf(to), '@' + st.me) : 0
    const newer = mark ? list.filter(m => m.id > mark) : []
    const shown = earlier ? list.slice(-30) : newer.length ? newer.slice(-40) : list.slice(-15)
    const above = []
    if (!earlier) above.push('', dim('── ') + lagoon(titleOf(st, to)) + dim(to.kind === 'dm' ? ' ' : ` · ${to.space} `) + dim('─'.repeat(12)) + (newer.length ? lagoon(' ' + t(newer.length === 1 ? '{n} new line' : '{n} new lines', { n: newer.length })) : ''))
    if (!shown.length) above.push(dim('  ' + t(earlier ? 'nothing earlier' : 'nothing said here yet')))
    for (const m of list) st.lines.set(m.id, m)
    print(above, shown.map(m => said(st, m)))
    if (shown.length) st.oldest = shown[0].id
    if (!earlier && list.length) { last = list.at(-1).id; await seen(st, to, last) } else if (!earlier) last = 0
    if (had) opened = to
  }
  // The conversations read in this run, their last lines: going back to one, or on to the next unread, waits for nothing.
  const talks = new Map()
  let opened = null // the one that stands as it was kept, not yet asked for again
  function keepTalk(to, list) {
    if (to.kind === 'pa') return // how an answer stands changes under it
    const key = keyOf(to)
    talks.delete(key); talks.set(key, { at: Date.now(), list: list.slice(-60) })
    if (talks.size > 24) talks.delete(talks.keys().next().value)
  }
  /** Reads the next unread conversations before they are asked for: Tab then shows them at once. They stay unread. */
  async function ahead() {
    for (const to of fresh(st).slice(0, 2)) {
      if (closed || Date.now() - (talks.get(keyOf(to))?.at || 0) < 300_000) continue
      try { const list = await lines(to); if (list.length) keepTalk(to, list) } catch { return }
    }
  }
  async function go(to) {
    if (sameTalk(to, st.cur)) return
    onHome = false
    visits++
    st.prev = st.cur; st.cur = to; last = 0; st.oldest = undefined; st.lines = new Map()
    if (to.kind === 'group') for (const s of st.spaces) for (const g of s.groups) if (s.login === to.space && g.id === to.id) g.unread = false
    if (to.kind === 'dm') delete st.dms[to.login.toLowerCase()]
    draw()
    await show(to)
    if (opened === to) { opened = null; await poll() }
  }
  /** As go(), for a key: the lines come when they come, and what is typed meanwhile goes on. */
  let opening = Promise.resolve()
  const visit = to => {
    opening = guard(() => go(to))
    if (!closed && !screen) draw() // the key is seen to have been taken: the list it was pressed in goes, whatever the site takes
  }
  async function home() { visits++; st.prev = st.cur ?? st.prev; st.cur = null; showHome(); await waiting(t('reading your spaces…'), () => load(st)); if (onHome) draw() }
  /** Says at the foot that `fn` is waited for, once it takes longer than a moment. */
  async function waiting(text, fn) {
    const mine = { text: plain(text), at: Date.now() }
    st.busy = mine
    try { return await fn() } finally { if (st.busy === mine) { st.busy = null; if (Date.now() - mine.at > 200 && !closed) draw() } }
  }
  // Lines go out one after another, in the order they were written, and never hold the line back: each stands above it
  // until the site has it, then in what was said.
  let sending = Promise.resolve(), leavingAfter = false
  /** Leaves once what was sent is on the site: at once where nothing is on its way, and at the second asking whatever is. */
  function leave() {
    if (leavingAfter || !st.outbox?.length) return close()
    leavingAfter = true
    st.busy = { text: t('sending your last line, then leaving'), at: 0 }
    draw()
    void sending.then(() => { if (leavingAfter) close(); else { st.busy = null; draw() } })
  }
  function send(o) {
    o.at = Date.now()
    st.outbox = [...st.outbox || [], o]
    draw()
    const done = () => { st.outbox = st.outbox.filter(x => x !== o) }
    sending = sending.then(() => (closed ? null : guard(async () => {
      try {
        if (o.files.length) await sendFiles(o.to, o.files.map(f => f.path), o.text)
        else { const m = await say(o.to, o.text); o.id = o.to.kind === 'pa' ? m?.id * 3 - 2 : m?.id }
      } catch (e) {
        done()
        leavingAfter = false // it is on the line again: nobody leaves without it
        // nothing typed is lost: back on the line, or, where something else is being written by now, on the way to it with ↑
        if (!st.line.text && !st.files.length) { st.line = { text: o.typed, at: o.typed.length }; st.files = o.files }
        else if (!signedOut(e)) print(dim(t('Not sent; ↑ brings it back: {text}', { text: cut(o.typed.split('\n')[0], 60) })))
        throw e
      }
      await opening
      if (sameTalk(o.to, st.cur)) await poll()
      done()
      draw()
      if (o.to.kind === 'dm' && !o.files.length) await standIn(o.to, o.text)
    })))
    return sending
  }
  /** Files into a conversation, with a line: team.js checks them (no key, no secret, four at most, 25 MB) and sends. */
  async function sendFiles(to, paths, text = '') {
    if (to.kind === 'pa') throw new Error(t('Files do not go to a Personal Agent: send them in a group or to the person.'))
    const log = console.log
    console.log = () => {} // team.js says what it did for a command's reader; here the conversation shows it
    try { await (await import('./team.js')).send([to.kind === 'group' ? `team:${to.space}/${to.id}` : '@' + to.login, ...paths, ...(text.trim() ? ['--say', text.trim()] : [])]) } finally { console.log = log }
  }
  async function command(name, args, rest) {
    switch (name) {
      case 'home': return await home()
      case 'spaces': return print('', st.spaces.length ? st.spaces.map(spaceLine) : t('You are in no team space yet.'), '')
      case 'project': return pickProject(rest || '')
      case 'help': case '?': return print('', help(st.me), '')
      case 'quit': case 'q': case 'exit': return leave()
      case 'who': {
        const s = st.spaces.find(x => x.login === (args[0] || st.cur?.space)) || st.spaces[0]
        if (!s) return print(dim(t('You are in no team space yet.')))
        await load(st)
        const { whoText } = await import('./people.js')
        return print('', whoText({ space: s.login, at: Date.now(), people: s.people, agents: s.agents }).split('\n').slice(0, -1), '')
      }
      case 'earlier': return st.cur ? await show(st.cur, { earlier: true }) : print(dim(t('Pick a conversation first.')))
      case 'open': { const u = st.cur ? (st.cur.kind === 'pa' ? `${site()}/spaces/${st.cur.space}/personal/${st.cur.login}` : st.cur.kind === 'group' ? `${site()}/spaces/${st.cur.space}/chat?group=${st.cur.id}` : `${site()}/channels/@${st.cur.login}`) : `${site()}/spaces`; (await import('./login.js')).openUrl(u); return print(dim(u)) }
      case 'find': {
        const n = args.length === 1 && /^\d+$/.test(args[0]) ? Number(args[0]) : 0, hit = st.found?.[n - 1]
        if (hit) {
          // there, and what was said up to it; a direct conversation opens at its end
          st.prev = st.cur ?? st.prev
          if (!sameTalk(hit.to, st.cur)) await go(hit.to)
          if (hit.to.kind !== 'group' || st.lines.has(hit.id)) return draw()
          const upTo = (await lines({ ...hit.to }, { before: hit.id + 1 })).slice(-8)
          print('', dim('── ' + t('what was said up to that line') + ' ──'), upTo.map(m => said(st, m)), dim('── ' + t('/earlier goes on from here; a new line shows below') + ' ──'))
          st.oldest = upTo[0]?.id ?? st.oldest
          return draw()
        }
        const words = args.filter(Boolean).slice(0, 8)
        if (!words.length) return print(dim(t('/find <words>')))
        const all = await search(st, words)
        if (!all.length && all.failed) throw all.failed
        st.found = all.sort((a, b) => b.created_at - a.created_at).slice(0, 20)
        if (!st.found.length) return print(dim(t('Nothing said here holds “{words}”.', { words: words.join(' ') })))
        return print('', foundLines(st, st.found, words), dim('  ' + t('/find <number> goes to one') + (all.length > 20 ? ' · ' + t('the newest {n} are shown', { n: 20 }) : '')))
      }
      case 'allow': case 'deny': {
        await askAgain()
        const open = st.asks || [], n = Number(String(args[0] || '').replace(/^#/, ''))
        // without a number only the one question there is, and only once it has stood here long enough to be read
        const q = args[0] ? open.find(x => x.id === n) : open.length === 1 && Date.now() - (askedAt.get(open[0].id) || Infinity) > 1500 ? open[0] : null
        if (!q && args[0]) return print(dim(t('That one is over: answered already, or its session went on.')))
        if (!q && open.length) return print(dim(t('Which one: {list}', { list: open.map(x => `/${name} ${x.id} (${called(st, x.agent)})`).join(' · ') })))
        if (!q) return print(dim(st.asksOn ? t('No session of yours asks leave for anything.') : t('Sessions ask only in their own windows until you turn answering on: {url}', { url: site() + '/settings/agents#answers' })))
        const said = text => { if (!onHome) return print(dim(text)); st.said = { text, at: Date.now() }; draw() }
        try { await post(`/api/desktop/asks/${q.id}`, { agent: q.agent, answer: name }) } catch (e) {
          if (e.status !== 409) throw e
          st.asks = open.filter(x => x !== q)
          return said(t('That one is over: answered already, or its session went on.'))
        }
        st.asks = open.filter(x => x !== q)
        return said(name === 'allow' ? t('Allowed: {agent} goes on.', { agent: called(st, q.agent) }) : t('Denied: {agent} is told so.', { agent: called(st, q.agent) }))
      }
      case 'join': case 'decline': {
        const inv = st.invitations.find(i => i.login.toLowerCase() === String(args[0] || '').toLowerCase()) || (!args[0] && st.invitations.length === 1 && st.invitations[0])
        if (!inv) return print(dim(st.invitations.length ? t('Which one: {list}', { list: st.invitations.map(i => `/${name} ${i.login}`).join(' · ') }) : t('No invitation waits for you.')))
        await call('POST', `/spaces/${enc(inv.login)}/invitation`, { body: new URLSearchParams({ accept: name === 'join' ? '1' : '0' }), text: true, timeout: 20_000 })
        await load(st)
        if (name === 'decline') return print(dim(t('Declined the invitation to {space}.', { space: inv.login })))
        print(lagoon(t('Joined {space}.', { space: inv.login })))
        const first = groupsOf(st).find(g => g.space === inv.login)
        return first ? await go(first) : draw()
      }
      case 'reply': {
        // /reply words · /reply @name words · /reply 12 words: under the last line someone else wrote here, theirs, or that one
        if (!st.cur) return print(dim(t('Pick a conversation first.')))
        if (st.cur.kind === 'pa') return print(dim(t('A Personal Agent takes a new question, not an answer under one.')))
        const m = /^(?:@([\p{L}\p{N}_-]+)\s+|#?(\d+)\s+)?([\s\S]+)$/u.exec(rest || '')
        if (!m) return print(dim(t('/reply [@name | number] <words>')))
        const theirs = [...st.lines.values()].filter(x => !(x.by === st.me && !x.personal_owner)), name = m[1] && m[1].toLowerCase()
        const login = name && (Object.entries(namesOf(st)).find(([, n]) => n.toLowerCase() === name)?.[0] || name)
        const under = m[2] ? st.lines.get(Number(m[2])) : login ? theirs.filter(x => x.by.toLowerCase() === login).at(-1) : theirs.at(-1)
        if (!under) return print(dim(m[2] ? t('No line {n} was read here. /earlier shows older ones.', { n: m[2] }) : login ? t('@{name} wrote nothing here that was read. /earlier shows older lines.', { name: m[1] }) : t('Nobody else has written here yet.')))
        const sent = await say(st.cur, m[3], under)
        if (sent?.id) st.lines.set(sent.id, sent)
        return await poll()
      }
      case 'usage': case 'quota': { await load(st); return print('', usageLines(st), '') }
      case 'handoff': {
        // /handoff @other [12]: what one agent failed at or finished goes on with another, under the same line
        if (st.cur?.kind !== 'group') return print(dim(t('Work is handed out in a group: go to it first.')))
        const m = /^@([\p{L}\p{N}_-]+)(?:\s+#?(\d+))?$/u.exec((rest || '').trim())
        if (!m) return print(dim(t('/handoff @agent [number]')))
        const typed = m[1].toLowerCase(), next = everyone(st).find(x => x.agent && [x.login, called(st, x.login)].some(n => n.toLowerCase() === typed))
        if (!next) return print(dim(t('No agent @{name} in your spaces.', { name: m[1] })))
        const all = [...st.lines.values()].filter(x => x.by === st.me && !x.personal_owner && x.to?.length), line = m[2] ? all.find(x => x.id === Number(m[2])) : all.at(-1)
        if (!line) return print(dim(t('No work of yours to hand on was read here. /earlier shows older lines.')))
        const from = line.to.find(x => x.state === 'failed' && x.name !== next.login) || line.to.find(x => x.state === 'done' && x.name !== next.login)
        if (!from) return print(dim(t('{agent} still has it: it can be handed on once that ends.', { agent: called(st, line.to[0].name) })))
        const words = line.text.replace(new RegExp(`(^|\\s)@(${line.to.map(x => x.name).join('|')})(?![\\w/-])`, 'gi'), '$1').trim()
        const sent = await say(st.cur, `@${next.login} ${words}`, line, { transfer_from: from.name })
        if (sent?.id) st.lines.set(sent.id, sent)
        st.resent.add(line.id + ' ' + from.name)
        print(dim(t('Handed on from {from} to {to}, with what was said under it.', { from: called(st, from.name), to: called(st, next.login) })))
        return await poll()
      }
      case 'retry': {
        // /retry · /retry 12: the reader's last line an agent could not take, or that one, to those who could not
        if (st.cur?.kind !== 'group') return print(dim(t('Work is handed out in a group: go to it first.')))
        const n = Number(String(args[0] || '').replace(/^#/, '')), all = [...st.lines.values()].filter(m => stuck(st, m).length)
        const m = n ? all.find(x => x.id === n) : all.at(-1)
        if (!m) return print(dim(n ? t('Nothing of line {n} waits to be sent again.', { n }) : t('Nothing here waits to be sent again.')))
        const to = stuck(st, m), at = `/api/spaces/${enc(st.cur.space)}/groups/${st.cur.id}/messages/${m.id}`
        if (m.files.length && to.some(x => x.state === 'failed')) return print(dim(t('That line carried files: drag them in again and write it once more.')))
        for (const x of to.filter(x => x.state === 'late')) { await post(at + '/redispatch', { agent: x.name }); st.resent.add(m.id + ' ' + x.name) }
        const failed = to.filter(x => x.state === 'failed')
        if (failed.length) {
          // those who did take it are named without the @: they are not asked twice
          const others = m.to.filter(x => !failed.includes(x)).map(x => x.name)
          const text = others.reduce((s, a) => s.replace(new RegExp(`@(${a})(?![\\w/-])`, 'gi'), '$1'), m.text)
          const sent = await say(st.cur, text, m)
          for (const x of failed) st.resent.add(m.id + ' ' + x.name)
          if (sent?.id) st.lines.set(sent.id, sent)
        }
        print(dim(t('Sent again to {agents}.', { agents: to.map(x => called(st, x.name)).join(', ') })))
        return await poll()
      }
      case 'session': return command('sessions', ['devices', ...args], rest)
      case 'sessions': case 'agents': case 'ss': {
        st.sessionAccess = sessionAccess()
        const scope = args[0]?.toLowerCase()
        if (scope === 'all' || scope === 'devices') {
          st.picker = openInventory(scope, args.slice(1).join(' '))
          return draw()
        }
        await sessionsHere(200)
        // the ones here at once; the site's under them when it has answered
        const p = st.picker = sessionsPicker(st, [], [], rest)
        p.asking = true
        draw()
        later(async () => {
          const [team, mine] = await Promise.all([teamSessions(st), ownSessions(st)])
          // which Codex ones another program holds is asked once, here: each asking runs lsof where there is a lock at all
          for (const s of st.project?.sessions || []) Object.assign(s, { shared: team.find(x => x.hash === s.hash)?.group, held: s.kind === 'codex' && !!held(s) })
          p.asking = false
          if (st.picker !== p) return
          p.items = sessionsPicker(st, team, mine, rest).items
          draw()
        })
        return
      }
      case 'resume': case 'r': {
        const s = (st.project?.sessions || [])[Number(args[0]) - 1]
        if (!s) return print(dim(t('/resume <number>: /sessions lists them')))
        if (sessionAccess() === 'full') return resumeLocal(s, 'full')
        if (held(s)) return resumeLocal(s, 'view')
        return await handOver(resumeCommand(s), s.cwd, s.kind)
      }
      case 'fork': {
        const s = (st.project?.sessions || [])[Number(args[0]) - 1]
        if (!s) return print(dim(t('/fork <number>: /sessions lists them')))
        return await handOver(forkCommand(s), s.cwd, s.kind)
      }
      case 'recall': {
        const n = args.length === 1 && /^\d{1,2}$/.test(args[0]) ? st.recalled?.[Number(args[0]) - 1] : null
        if (n) return askOf(n.ref, [n.device, n.project, n.title])
        const { findAll } = await import('./recall.js'), words = (rest || '').trim().slice(0, 400)
        if (!words) return print(dim(t('/recall <words>')))
        print(dim(t('Looking through the sessions of all your computers…')))
        const r = await findAll(words, remotes())
        st.recalled = r.hits
        return print('', ...recallLines(r, cols()), '')
      }
      case 'consult': {
        const [first = '', ...more] = (rest || '').trim().split(/\s+/), text = (rest || '').trim().slice(first.length).trim()
        if (!more.length) return print(dim(t('/consult <session> <question>')))
        const { everySession, give, matching } = await import('./dispatch.js')
        const { list } = await everySession(), found = matching(list, first)
        if (found.length !== 1) return print(dim(found.length ? t('{n} sessions match {words}: choose one in /session with ?.', { n: found.length, words: first }) : t('No session of yours matches {words}. /recall finds one by what was said in it.', { words: first })))
        try { return print(handedLine(give(found[0], text, { ask: true }))) } catch (e) { return print(sand([refusal(e.message), refusal(e.more?.hint)].filter(Boolean).join(' '))) }
      }
      case 'dispatch': {
        // /dispatch · /dispatch 1a2b3c4d run the tests · /dispatch stop 1a2b3c4d
        const [first = '', ...more] = (rest || '').trim().split(/\s+/), list = handed()
        if (!first) return print('', ...(list.length ? list.slice(0, 12).map(s => handedLine(s)) : [dim(t('Nothing given yet. In /session, D on a session of another computer gives it work.'))]), '')
        if (first === 'stop') {
          const s = list.find(x => !hasEnded(x) && (!more[0] || x.id.startsWith(more[0])))
          if (!s) return print(dim(t('Nothing given from here is under way.')))
          return halt(s.id)
        }
        const { elsewhere, give, matching } = await import('./dispatch.js')
        const fresh = more[0] === '--new', words = (rest || '').trim().slice(first.length).trim().replace(/^--new\s*/, '')
        const found = matching(await elsewhere(), first)
        if (!words) return print(dim(t('/dispatch <session> <what to do>')))
        if (found.length !== 1) return print(dim(found.length ? t('{n} sessions match {words}: choose one in /session with D.', { n: found.length, words: first }) : t('No session on your other computers matches {words}.', { words: first })))
        let s
        try { s = give(found[0], words, { fresh }) } catch (e) { return print(sand([refusal(e.message), refusal(e.more?.hint)].filter(Boolean).join(' '))) }
        return print(handedLine(s))
      }
      case 'share': case 'unshare': {
        // one of this computer by its number in /sessions; without a number, the one `s` was pressed on there
        const m = /^(\d+)?\s*([\s\S]*)$/.exec((rest || '').trim()), chosen = m[1] ? (st.project?.sessions || [])[Number(m[1]) - 1] : st.sharing
        if (!chosen) return print(dim(t('/{name} <number>: /sessions lists them', { name })))
        if (!chosen.hash) return print(dim(t('Only a session of yours can be shown.')))
        const team = (await teamSessions(st)).find(x => x.hash === chosen.hash)
        if (name === 'unshare') {
          if (!team) return print(dim(t('No group shows it.')))
          await call('DELETE', `/api/spaces/${enc(team.space)}/groups/${team.groupId}/sessions/${team.id}`)
          st.sharing = null
          return print(dim(t('#{group} no longer shows it.', { group: team.group })))
        }
        if (team) return print(dim(t('#{group} shows it already. /unshare first to show it elsewhere.', { group: team.group })))
        const g = groupNamed(st, m[2])
        if (!g) return print(dim(m[2] ? t('There is no group {name} here.', { name: '#' + m[2].replace(/^#/, '') }) : t('Which group: /share {n} #group', { n: m[1] || '' }).replace('  ', ' ')))
        // the site knows a session once this space's listener on its computer reported it
        const at = `/api/spaces/${enc(g.space)}/groups/${g.id}/sessions`, known = ((await get(at)).available || []).find(x => x.hash === chosen.hash)
        if (!known) return print(dim(t('The site does not know this session: its computer reports it while its agent listens for {space} (shoal standby {space} on), among the last 20 at work.', { space: g.space })))
        await post(`${at}/${known.id}/map`, {})
        st.sharing = null
        return print(lagoon(t('#{group} shows it now.', { group: g.name })), dim('  ' + t('The team sees its branch and how it stands, not what is said in it. A line that names @{agent} there reaches it. /unshare takes it back.', { agent: plain(known.agent) })))
      }
      case 'race': return await raceHere(rest || '')
      case 'switch': {
        const { batonCommand, pickBaton } = await import('./baton.js')
        if (!/\d/.test(rest || '')) await sessionsHere(200) // the last one is meant, as of now; a number is of the list as it was shown
        const list = st.project?.sessions || []
        if (!list.length) return print(dim(t('No session of the last days in this project.')))
        const got = pickBaton(args, list)
        if (!got) return print(dim(t('/switch [number] [claude|codex]: /sessions lists them')))
        print(dim(t('{to} goes on from {from}: {title}', { to: clientName(got.to), from: clientName(got.from.kind), title: plain(got.from.title) || t('Untitled session') })))
        return await handOver(batonCommand(got.from, got.to), got.from.cwd, got.to)
      }
      case 'claude': case 'codex': return await handOver(startCommand(name, rest || ''), st.project?.dir || process.cwd(), name === 'codex' ? 'codex' : 'claude-code')
      case 'meet': {
        // /meet @name [what about]: their Personal Agent and mine work out a time
        const m = /^@([\p{L}\p{N}_-]+)(?:\/ai)?\s*([\s\S]*)$/u.exec(rest || '')
        if (!m) return print(dim(t('/meet @name [what about]')))
        const typed = m[1].toLowerCase(), login = Object.entries(namesOf(st)).find(([, n]) => n.toLowerCase() === typed)?.[0] || typed
        if (login === st.me.toLowerCase()) return print(dim(t('That is you: name someone else.')))
        const them = paOf(st, login)
        if (!them) return print(dim(t('@{name} keeps no Personal Agent in your spaces: ask them directly.', { name: m[1] })))
        return await meet(them, m[2].trim())
      }
      case 'answered': {
        // what my Personal Agent said for me, and putting one of them right
        const mine = paOf(st, st.me)
        if (!mine) return print(dim(t('You keep no Personal Agent in your spaces: turn one on on the site.')))
        const at = `/api/spaces/${enc(mine.space)}/personal/${enc(st.me)}/answered`
        if (!rest) return print('', answeredLines(st, await get(at)), '')
        const m = /^#?(\d+)\s+([\s\S]+)$/.exec(rest)
        if (!m) return print(dim(t('/answered [<number> <the right answer>]')))
        const done = await post(`${at}/${m[1]}`, { text: m[2] })
        return print(dim(done.told === 'group' ? t('Put right: your line is in the group under its answer, and it is a note of yours from now on.') : t('Put right: whoever asked sees your answer, and it is a note of yours from now on.')))
      }
      case 'files': {
        // the team files of the space this conversation is in (the first space, from the first screen)
        const space = st.cur?.space || st.spaces[0]?.login
        if (!space) return print(dim(t('You are in no team space yet.')))
        return print('', await filesLines(space, rest || ''), '')
      }
      case 'send': {
        if (!st.cur) return print(dim(t('Pick a conversation first.')))
        if (!args.length) return print(dim(t('/send <file> [<file>…]')))
        await sendFiles(st.cur, args)
        return await poll()
      }
      case 'signout': {
        await post('/api/desktop/sign-out', {}).catch(() => {})
        ;(await import('./person.js')).forget()
        print(dim(t('Signed out of this terminal. Your agents stay signed in.')))
        return close()
      }
      case 'notify': {
        const on = args[0] ? args[0] === 'on' : pref('notify') === false
        if (args[0] && !['on', 'off'].includes(args[0])) return print(dim(t('/notify on or /notify off')))
        setPref('notify', on)
        return print(dim(on ? t('Notifications are on: a line written to you, your name in a group, a session that asks leave, while this window is not in front.') : t('Notifications are off. The bell still rings.')))
      }
      case 'motion': {
        const on = args[0] ? args[0] === 'on' : pref('motion') === false
        if (args[0] && !['on', 'off'].includes(args[0])) return print(dim(t('/motion on or /motion off')))
        setPref('motion', on)
        return print(dim(on ? t('The fish swim on the first screen while their sessions work.') : t('The first screen stands still.')))
      }
      case 'lang': case 'language': {
        // the person's choice, kept for the next time; the screen is said again in it
        if (args[0] && !chooseLang(args[0])) return print(dim(t('/lang zh or /lang en')))
        if (!args[0]) chooseLang(lang() === 'zh' ? 'en' : 'zh')
        print(lagoon(t('Language: English. /lang zh switches to Chinese.')))
        return st.cur ? draw() : showHome()
      }
      default: return print(dim(t('No command /{name}. /help lists them.', { name })))
    }
  }
  const hist = newHistory(history?.load() || [])
  async function submit() {
    const text = st.line.text
    if (remember(hist, text)) history?.save(hist.list)
    st.line = { text: '', at: 0 }; st.picker = null
    const what = parseLine(st, text), files = st.files
    // what was dropped here goes with the line, or alone: a command or a move to another conversation leaves it attached
    if (files.length && (what.do === 'nothing' || what.do === 'say')) {
      const to = what.do === 'say' ? what.to : st.cur
      if (!to) return print(dim(t('Pick where they go first: # a group or @ someone. They stay attached.')))
      st.files = []
      if (!sameTalk(to, st.cur)) visit(to)
      return void send({ to, text: what.do === 'say' ? what.text : '', files, typed: text })
    }
    if (what.do === 'nothing') return draw()
    if (what.do === 'tell') return print(dim(what.text))
    if (what.do === 'go') return visit(what.to)
    if (what.do === 'command') {
      if (['quit', 'q', 'exit', 'home', 'help'].includes(what.name)) return await command(what.name, what.args, what.rest)
      await opening // it may be about what is said there
      return await waiting('/' + what.name, () => command(what.name, what.args, what.rest))
    }
    if (!sameTalk(what.to, st.cur)) visit(what.to)
    void send({ to: what.to, text: what.text, files: [], typed: text })
  }
  // A question written to someone who is away: their Personal Agent, where they keep one, is asked the same in private,
  // and what it answers shows here, to the writer alone. The line itself still waits for the person.
  async function standIn(to, text) {
    const pa = paOf(st, to.login)
    if (!pa || pa.mine || pa.person.online || !asks(text)) return
    if (text === agreed) { agreed = ''; return } // what the two agents arrived at is for the person to confirm, not for the agent again
    let q
    try { q = await post(`/api/spaces/${enc(pa.space)}/personal/${enc(pa.login)}/questions`, { text }, 60_000) } catch { return } // an extra: the line is written either way
    if (!q?.id) return
    print(dim(t('@{name} is away: their Personal Agent is asked the same, in private', { name: pa.login })))
    standins.push({ to, pa, id: q.id, until: Date.now() + 90_000 })
    await settle()
  }
  // /meet: the two Personal Agents work out a time. Each is asked a fact about its own person's time and never to agree
  // to anything: an agent hands a decision on to its person, and the time is confirmed by the two people.
  // The two Personal Agents, in turn. Mine is asked when I am free; what it says goes with the question to
  // theirs, which answers with a time both have; that time is then put on my line to them, for me to send or change.
  const ask = (pa, text) => post(`/api/spaces/${enc(pa.space)}/personal/${enc(pa.login)}/questions`, { text }, 60_000)
  const asked = (pa, id) => get(`/api/spaces/${enc(pa.space)}/personal/${enc(pa.login)}/questions/${id}`).catch(() => null)
  const paLine = (pa, q) => said(st, tidy({ id: 0, by: pa.login, agent: true, personal_owner: pa.login, personal_source: q.source, personal_files: q.files, text: q.answer, created_at: Date.now() }))
  async function meet(them, about) {
    const mine = paOf(st, st.me), me = called(st, st.me), topic = about ? t(', to talk about {about}', { about }) : ''
    const m = { them, about, topic, me, until: Date.now() + 90_000 }
    if (mine) {
      print(dim(t('Asking your Personal Agent when you are free…')))
      Object.assign(m, { step: 'mine', pa: mine, id: (await ask(mine, t(MEET.mine))).id })
    } else await theirs(m, '')
    meets.push(m)
  }
  async function theirs(m, free) {
    print(dim(t('Asking the Personal Agent of @{name} for a time you both have…', { name: m.them.login })))
    const text = free ? t(MEET.both, { me: m.me, them: called(st, m.them.login), topic: m.topic, free: cut(free.replace(/\s+/g, ' '), 600) })
      : t(MEET.next, { them: called(st, m.them.login), topic: m.topic })
    Object.assign(m, { step: 'theirs', pa: m.them, id: (await ask(m.them, text)).id, until: Date.now() + 90_000 })
  }
  async function settleMeets() {
    for (const m of [...meets]) {
      const q = await asked(m.pa, m.id)
      if (q?.state === 'thinking' && Date.now() < m.until) continue
      // what my own agent lists from the raw records is no free time: theirs is then asked without it
      const said = q?.state === 'answered' && q.source?.kind !== 'records' ? q : null
      if (said) print(paLine(m.pa, said))
      if (m.step === 'mine') { await theirs(m, said ? said.answer : ''); continue }
      meets.splice(meets.indexOf(m), 1)
      const name = m.them.login
      if (!said) { print(dim(t('@{name}/ai could not find a time: ask @{name} directly', { name }))); continue }
      const line = t('Our agents compared calendars{topic}. Yours says: {slot} Can you confirm?', { topic: m.topic, slot: cut(said.answer.replace(/\s+/g, ' '), 300) })
      const to = everyone(st).find(x => x.login === name && x.person)
      if (to && !st.line.text) { await go({ kind: 'dm', login: name, person: to.person }); agreed = line; st.line = { text: line, at: line.length }; print(dim(t('Enter sends this to @{name} to confirm, or change it first', { name }))) }
      else print(dim(t('To confirm, write to @{name}:', { name }) + ' ' + line))
    }
  }
  async function settle() {
    for (const s of [...standins]) {
      const q = await get(`/api/spaces/${enc(s.pa.space)}/personal/${enc(s.pa.login)}/questions/${s.id}`).catch(() => null)
      if (q?.state === 'thinking' && Date.now() < s.until) continue
      standins.splice(standins.indexOf(s), 1)
      const name = s.pa.login
      if (q?.state !== 'answered') print(dim(t('@{name}/ai has no answer to that: it waits for @{name}', { name })))
      else if (!sameTalk(s.to, st.cur)) print(dim(t('@{name}/ai answered what you wrote to @{name}: @{name}/ai then Enter to read it', { name })))
      else print([...said(st, tidy({ id: 0, by: name, agent: true, personal_owner: name, personal_source: q.source, personal_files: q.files, text: q.answer, created_at: Date.now() })),
        dim('        ' + t('only you see this; it is kept under @{name}/ai', { name }))])
    }
  }
  async function writeTo(x, dm = false) {
    if (!x.groupId) {
      st.picker = null
      return print(dim(t('That session runs on {device}, and no group shows it yet: s on it in /sessions shows it in one, and a line that names @{agent} there reaches it.', { device: x.device || t('another computer'), agent: x.agent })))
    }
    const to = await sessionDestination(st, x, dm)
    if (!to || to.kind === 'another') {
      st.picker.problem = to ? t('A line to @{agent} goes to its session last at work, not to this one.', { agent: x.agent }) : t('Session unavailable. Esc, then /sessions to refresh.')
      return draw()
    }
    st.picker = null
    await go(to)
    const word = dm ? '' : `@${x.agent} `
    st.line = { text: word, at: word.length }
    draw()
  }
  // What Space shows of a session. One of this computer: its last turns, from its own log. A teammate's: the site hands
  // a session's turns to its person alone, so one's own on another computer is read from there, and of anyone else's
  // there is what its group shows: its title, its branch, how it stands.
  async function peekOf(i) {
    if (i?.row) {
      const s = i.row
      return { title: s.title || t('Untitled session'), person: t('you'), agent: clientName(s.kind),
        turns: i.info.local && s.log ? sessionTurns(s) : [], notes: [[new Date(s.at).toLocaleString(), i.device, s.project, clientName(s.kind), s.branch].filter(Boolean).join(' · ')] }
    }
    if (!i) return null
    if (i.local) return { title: i.local.title || '…', person: t('you'), agent: clientName(i.local.kind), turns: sessionTurns(i.local), notes: [] }
    const x = i.team, mine = x.owner === st.me
    const r = mine && x.groupId ? await get(`/api/spaces/${enc(x.space)}/groups/${x.groupId}/sessions/${x.id}/events?limit=6`).catch(() => null) : null
    const turns = turnsOf(r?.events || [])
    return { title: x.label || '…', person: mine ? t('you') : called(st, x.owner), agent: x.agent, turns,
      notes: turns.length ? [] : [[x.agent, x.device, clientName(x.client), x.branch, standOf(x)[1], x.group && '#' + x.group].filter(Boolean).join(' · '),
        ...(!mine ? [t('only the part of it shown in the group can be seen from here')] : x.groupId ? [] : [t('what is said in it stays on that computer until a group shows it')])] }
  }
  // What is new in the conversation on screen. One at a time: a slow site never has two of these printing over each other.
  // One at a time, whoever asks: the timers do, and a line just sent, which must be read after it was taken.
  function poll() {
    const one = polling.then(pollOnce)
    polling = one.catch(() => {})
    return one
  }
  async function pollOnce() {
    if (showing || closed || !st.cur) return
    {
      const to = st.cur, from = last, list = await lines(to, { after: last || undefined })
      if (showing || from !== last || !sameTalk(to, st.cur)) return // another conversation was opened meanwhile, or this one again
      // work handed out earlier that an agent could not take after all: said once, under what was said since
      for (const m of to.handed || []) {
        const had = st.lines.get(m.id)
        if (!had || m.id > last) continue
        st.lines.set(m.id, m)
        const was = new Set(stuckLines(st, had)), now = stuckLines(st, m).filter(l => !was.has(l))
        if (now.length) print(dim(`  ${clock(m.created_at)} ${cut(m.text.split('\n')[0], 60)}`), now)
      }
      const news = list.filter(m => m.id > last) // show() set `last` for this conversation: 0 where nothing was said yet
      for (const m of news) st.lines.set(m.id, m)
      if (news.length) { print(news.map(m => said(st, m))); keepTalk(to, [...talks.get(keyOf(to))?.list || [], ...news]) }
      const mine = news.filter(m => m.by !== st.me && (to.kind === 'dm' || namesMe(m.text) || st.lines.get(m.reply_to)?.by === st.me)).at(-1)
      if (mine) tell(`${called(st, mine.by)}${to.kind === 'group' ? ' · #' + to.name : ''}`, mine.text)
      if (list.length && list.at(-1).id > last) { last = list.at(-1).id; await seen(st, to, last) }
    }
  }
  function resumeLocal(row, mode, fromPreview) {
    let plan
    try {
      const grant = sessionAccess() === 'full' ? 'full' : true
      plan = nativeCommand([row], { ref: sessionRef(row), mode }, grant, held)
    } catch (e) {
      const reason = resumeProblem(e.status || 20, row.kind)
      if (!st.picker) return print(dim(reason))
      st.picker.problem = reason
      return draw()
    }
    return handOver([plan.bin === process.execPath ? plan.bin : sessionBin(plan.bin), ...plan.args], plan.cwd, row.kind, false, fromPreview)
  }
  /** Opens a session of another of the reader's computers here (remote.js); `next` is what its reader's Enter leads to. */
  const goInto = (i, mode, next, again = false) => handOver([process.execPath, ENTRY, 'devices', 'connect', i.device, i.row.ref, mode, ...(again ? ['--after-preview'] : []),
    ...(i.info.key ? ['--key', i.info.key, ...(i.info.pub ? ['--pub', i.info.pub] : [])] : [])], process.cwd(), i.row.kind, true, next)
  function askWrite(i) {
    const p = st.picker
    // the list may have been laid out again meanwhile: the same session, or none
    const here = p?.items.find(x => x.info?.name === i.info.name && x.row?.ref === i.row.ref)
    if (here && !here.row.folderIssue && resumable(here)) { p.index = p.items.indexOf(here); p.confirm = here } else if (p) p.problem = t('View only')
    return draw()
  }
  /** A question for an earlier session, begun on the line. */
  function askOf(ref, names) {
    const text = `/consult ${ref.slice(0, 8)} `
    st.picker = null; st.line = { text, at: text.length }
    draw()
    return print(dim(t('A question for {session}: write it, then Enter.', { session: names.filter(Boolean).map(x => plain(x)).join(' · ') })))
  }
  /** Where a row of the first screen leads. A session is opened by its row in the list of all of them, with the same
   * keys and the same questions as there: the list stands behind it. */
  async function take(pick, k) {
    choose(pick)
    if (pick.talk) return k.name === 'enter' ? visit(pick.talk) : draw()
    if (pick.race) return k.name === 'enter' ? raceHere('', pick.race) : draw()
    if (pick.ask) return draw()
    const { item } = pick
    // several sessions of one name: Enter lists them, the other keys are for the newest
    const all = pick.more && k.name === 'enter'
    st.picker = openInventory('devices', all ? plain(item.row.title) : '')
    const at = st.picker.items.findIndex(x => x.info.name === item.info.name && x.row.kind === item.row.kind && (x.row.ref || x.row.key) === (item.row.ref || item.row.key))
    if (at < 0) { st.picker = null; return draw() }
    st.picker.index = at
    draw()
    return all ? undefined : await key(k)
  }
  /** What is left of the plans of this computer's clients, read off them: as the shell opens, then every few minutes.
   * What the clients keep is there at once; Claude Code is then asked where its own figure is old, which takes seconds. */
  async function readPlans() {
    if (readPlans.busy || closed) return
    readPlans.busy = true
    const take = plans => { const was = JSON.stringify(st.plans || {}); st.plans = plans; if (onHome && JSON.stringify(plans) !== was) draw() }
    try { take(await plansHere(Date.now(), false)); if (!closed) take(await plansHere()) } catch {} finally { readPlans.busy = false }
  }
  /** The row of the first screen that the keys are for, or none. */
  function choose(pick) { st.chosen = pick?.id || null; st.hint = pick || null }
  async function key(k) {
    const p = st.picker
    if (k.name === 'click') {
      const hit = onHome && !p && layout?.picks.find(x => x.line === k.row - 1)
      return hit ? await take(hit, { name: 'enter' }) : undefined
    }
    if (onHome && !p && !st.line.text && !st.files.length) {
      const picks = layout?.picks || [], now = chosen(), at = picks.findIndex(x => x.id === now?.id)
      // ↓ from the empty line goes up into the screen's rows (↑ is what was sent before); there both go row by row
      if (picks.length && k.name === 'down' && hist.at === null) { choose(picks[(at + 1) % picks.length]); return draw() }
      if (now && k.name === 'up') { choose(at > 0 ? picks[at - 1] : null); return draw() }
      if (now && k.name === 'escape') { choose(null); return draw() }
      if (now && !k.pasted && !k.combined) {
        // an ask that has just come up is not answered by a key meant for the line
        const answer = now.ask && k.name === 'text' && { y: 'allow', n: 'deny' }[k.text.toLowerCase()]
        if (answer) return Date.now() - (askedAt.get(now.ask.id) || 0) > 1500 ? await command(answer, [String(now.ask.id)]) : undefined
        if (k.name === 'enter' || (now.item && k.name === 'text' && /^[ d?？]$/i.test(k.text))) return await take(now, k)
      }
      if (now && k.name === 'text') st.chosen = null
    }
    if (p?.kind === 'sessions' && k.name === 'text' && k.text === ' ' && !k.pasted && !p.confirm) {
      const item = p.items[p.index]
      const row = item?.row || item?.local
      if (row && (row.kind === 'codex' || item.row && !item.info.local)) {
        const mode = openMode(item, st.sessionAccess)
        if (item.row && !item.info.local) {
          // from reading to writing: there it is asked for as from the list, unless this computer opens all with full access
          return goInto(item, 'preview', () => mode === 'full' ? goInto(item, mode, null, true) : askWrite(item))
        }
        return resumeLocal(row, 'preview', () => resumeLocal(row, mode))
      }
    }
    if (p?.kind === 'sessions' && p.scope) {
      const confirming = p.confirm, mode = inventoryAction(p, k, st.sessionAccess)
      if (mode) {
        p.problem = null
        if (mode === 'confirm') return draw()
        const i = p.items[p.index]
        p.peek = null
        if (!i.info.local) return goInto(i, mode, ['read-only', 'project-read-only'].includes(mode) ? () => askWrite(i) : null)
        return resumeLocal(i.row, mode)
      }
      if (confirming) return draw()
    }
    if (p?.kind === 'keys') { st.picker = null; if (k.name !== 'text' || k.text === '?') { if (k.text === '?') st.line = edit(st.line, k); return draw() } return await key(k) }
    if (k.name === 'suspend') return suspend?.({ off: () => { put(erase() + MODES_OFF); drawn = false; mouse = false; input.setRawMode?.(false) }, on: () => { input.setRawMode?.(true); output.write(MODES_ON); screen ? draw() : again() } })
    if (k.name === 'interrupt') { hist.at = null; if (st.line.text || p || st.files.length) { st.line = { text: '', at: 0 }; st.picker = null; st.files = []; return draw() }
      // the second one leaves: the first may have been meant for what was on the line a moment ago
      if (st.leaving && Date.now() - st.leaving < 2000) return leave()
      st.leaving = Date.now(); setTimeout(() => { if (!closed) { st.leaving = 0; draw() } }, 2000).unref?.()
      return draw() }
    if (k.name === 'eof') return st.line.text ? draw() : leave()
    if (k.name === 'redraw' && screen) return draw()
    if (k.name === 'redraw') { kept.length = homeStart = 0; output.write('\x1b[H\x1b[2J'); drawn = false; return draw() }
    if (p?.kind === 'sessions' && ['wheelUp', 'wheelDown', 'pageUp', 'pageDown', 'home', 'end'].includes(k.name)) {
      if (!p.items.length) return
      const { start = 0, total = p.items.length } = p.items[p.index].info || {}
      const last = start + total - 1, page = Math.max(1, st.rows - 5)
      const step = { wheelUp: -1, wheelDown: 1, pageUp: -page, pageDown: page, home: -last, end: last }[k.name]
      const next = Math.max(start, Math.min(last, p.index + step))
      if (p.index === next) return
      p.index = next; p.problem = null
      if (p.peek) p.peek = await peekOf(p.items[next])
      return draw()
    }
    if (k.name === 'wheelUp' || k.name === 'wheelDown' || k.name === 'pageUp' || k.name === 'pageDown') return
    if (p && (k.name === 'up' || k.name === 'down')) {
      if (p.kind === 'sessions') p.problem = null
      const { start = 0, total = p.items.length } = p.items[p.index]?.info || {}
      p.index = start + (p.index - start + (k.name === 'up' ? -1 : 1) + total) % Math.max(1, total)
      if (p.peek) p.peek = await peekOf(p.items[p.index]) // what is shown of a session follows the one chosen
      return draw()
    }
    if (p?.kind === 'sessions') {
      const i = p.items[p.index]
      if (k.name === 'escape') st.picker = null
      else if (p.hasSubagents && k.name === 'text' && k.text.toLowerCase() === 'a') {
        st.picker = toggleSubagents(p)
      } else if (p.scope && k.name === 'text' && k.text.toLowerCase() === 'r') {
        if (p.scope === 'devices') requestRefresh()
        st.picker = openInventory(p.scope, p.query, p)
        st.picker.problem = null
        if (st.picker.peek) st.picker.peek = await peekOf(st.picker.items[st.picker.index])
      } else if (p.scope && i && (k.name === 'left' || k.name === 'right')) {
        const starts = p.items.flatMap((x, n) => x.info === i.info && x.first ? [n] : [])
        const at = starts.findLastIndex(n => n <= p.index)
        p.index = starts[(at + (k.name === 'left' ? -1 : 1) + starts.length) % starts.length]
        p.top = p.index
        p.problem = null
        p.peek = null
      } else if (p.scope && i && k.name === 'enter') p.problem = t('View only')
      else if (p.scope && k.name === 'text' && /^[?？]$/.test(k.text) && !k.pasted && i?.row && (i.row.ref || sessionRef(i.row))) return askOf(i.row.ref || sessionRef(i.row), [i.info.local ? computer() : i.info.name, i.row.project, i.row.title])
      else if (p.scope && k.name === 'text' && /^d$/i.test(k.text) && !k.pasted && i?.row && !i.info.local && resumable(i)) {
        // begun on the line: which session it is, by the characters its list gives it, and what is to be done after it
        const text = `/dispatch ${i.row.ref.slice(0, 8)} `
        st.picker = null; st.line = { text, at: text.length }
        draw()
        return print(dim(t('Work for {session}: write what is to be done, then Enter.', { session: [i.info.name, i.row.project, i.row.title].filter(Boolean).join(' · ') })))
      }
      else if (k.name === 'text' && k.text === 'd' && sessionDM(st, i?.team)) return await writeTo(i.team, true)
      else if (k.name === 'enter' && i?.team) return await writeTo(i.team)
      else if (st.sessionAccess === 'full' && i?.local && !k.pasted && !k.combined && k.name === 'text' && /^v$/i.test(k.text)) {
        st.picker = null
        return resumeLocal(i.local, 'read-only')
      } else if (k.name === 'enter' && i?.local) { st.picker = null; return await command('resume', [String(i.n)]) }
      else if (k.name === 'text' && k.text === 'f' && i?.local) { st.picker = null; return await command('fork', [String(i.n)]) }
      else if (k.name === 'text' && k.text === 's' && (i?.local || (i?.mine && i.team))) {
        // begun on the line, to be sent or not: what a group shows, the team sees
        const s = i.local || i.team, shownIn = i.local ? s.shared : s.group, g = groupNamed(st, '') || groupsOf(st).find(x => !i.team || x.space === i.team.space)
        st.sharing = s; st.picker = null
        const text = (shownIn ? '/unshare' : '/share') + (i.local ? ' ' + i.n : '') + (shownIn ? '' : ` #${g?.name || ''}`)
        st.line = { text, at: text.length }
      } else if (k.name === 'text' && k.text === ' ' && !k.pasted && i) { p.problem = null; p.peek = p.peek ? null : await peekOf(i) }
      else if (k.name === 'tab' && i) { p.index = nextGroup(p); p.peek = null; p.problem = null }
      return draw()
    }
    if (k.name === 'yank') { if (st.killed) st.line = edit(st.line, { name: 'text', text: st.killed }); return draw() }
    if (k.name === 'past') { if (p?.kind === 'past') p.index = Math.min(p.index + 1, Math.max(0, p.items.length - 1)); else { st.drafted = st.line.text; st.line = { text: '', at: 0 }; st.picker = pastPicker(hist.list, '') } return draw() }
    if (p?.kind === 'past') {
      if (k.name === 'escape' || k.name === 'enter' || k.name === 'tab') {
        const text = k.name === 'escape' ? st.drafted : p.items[p.index]?.text ?? st.line.text
        st.picker = null; st.line = { text, at: text.length }
        return draw()
      }
      if (!['up', 'down', 'pageUp', 'pageDown'].includes(k.name)) { st.line = edit(st.line, k); st.picker = pastPicker(hist.list, st.line.text); return draw() }
    }
    if (!p && k.name === 'text' && k.text === '?' && !k.pasted && !k.combined && !st.line.text && !st.files.length) { st.picker = { kind: 'keys', items: [], index: 0 }; return draw() }
    // no list open: ↑ and ↓ go row by row in what is being written, and from its first or last row on to what was sent before
    if (!p && (k.name === 'up' || k.name === 'down')) {
      const row = rowBy(st.line, k.name === 'up')
      if (row) { st.line = row; return draw() }
      const was = recall(hist, st.line.text, k.name === 'up')
      if (was !== null) st.line = { text: was, at: was.length }
      return draw()
    }
    if (p && (k.name === 'tab' || k.name === 'enter')) {
      const i = p.items[p.index]
      if (p.kind === 'project') {
        if (!i) return draw()
        st.projectFilter = i.group ? { group: i.group, label: i.label } : null
        st.line = { text: '', at: 0 }
        st.picker = null
        return onHome ? draw() : await home()
      }
      if (!i) { st.picker = null; return k.name === 'enter' ? await submit() : draw() }
      // a command: Tab completes it; Enter runs it, or completes it where it does nothing without what follows
      if (p.kind === '/' && i.cmd.name === 'project') return pickProject('')
      if (p.kind === '/') { st.line = takeCommand(st.line, p, i); st.picker = null; return k.name === 'enter' && !i.cmd.needs ? await submit() : draw() }
      // a command whose last word is that very name already: there is nothing to complete, and Enter sends it
      if (p.kind === '@' && k.name === 'enter' && st.line.text.startsWith('/') && st.line.at === st.line.text.length && st.line.text.slice(p.from).toLowerCase() === i.label.toLowerCase()) { st.picker = null; return await submit() }
      // a name alone on the line, taken with Enter, is where to go; anywhere else it is completed and the line goes on
      const alone = p.kind === '@' && p.from === 0 && st.line.at === st.line.text.length
      if (p.kind !== '@' || (k.name === 'enter' && alone && reachable(st, i.target))) { st.line = { text: '', at: 0 }; st.picker = null; return visit(i.target) }
      const { text, at } = st.line, word = i.label + ' '
      st.line = { text: text.slice(0, p.from) + word + text.slice(at), at: p.from + word.length }
      st.picker = null
      return draw()
    }
    if (k.name === 'escape') { if (p) { st.picker = null; if (p.kind === 'jump' || p.kind === 'project') st.line = { text: '', at: 0 }; return draw() } return st.prev ? visit(st.prev) : draw() }
    if (k.name === 'jump') { st.line = { text: '', at: 0 }; st.picker = pickerFor(st, true); return draw() }
    // a backslash at the end of the line, then Enter: the line goes on, for a terminal that tells no other key apart
    if (k.name === 'enter' && st.line.at === st.line.text.length && /(^|[^\\])\\$/.test(st.line.text)) { st.line = edit(edit(st.line, { name: 'backspace' }), { name: 'newline' }); return draw() }
    if (k.name === 'enter') return await submit()
    if (k.name === 'newline' && p?.kind === 'jump') return draw()
    if (k.name === 'tab' || k.name === 'back') { if (!st.line.text) { const next = fresh(st)[0]; if (next) return visit(next) } return draw() }
    // a file dropped on the terminal is pasted as its path: it is attached, not written into the line
    if (k.name === 'text' && (k.pasted || k.text.length > 3) && p?.kind !== 'jump') {
      const found = filesIn(k.text).filter(f => !st.files.some(x => x.path === f.path))
      if (found.length) {
        const room = MOST_FILES - st.files.length
        st.files = [...st.files, ...found.slice(0, room)]
        return found.length > room ? print(dim(t('{n} files at most in one message.', { n: MOST_FILES }))) : draw()
      }
    }
    if (k.name === 'backspace' && !st.line.text && st.files.length) { st.files = st.files.slice(0, -1); return draw() }
    const typed = st.line.text
    st.line = edit(st.line, k)
    if (['kill', 'word', 'wordDelete'].includes(k.name) && typed.length > st.line.text.length) st.killed = typed.slice(st.line.at, st.line.at + typed.length - st.line.text.length)
    if (st.line.text !== typed) hist.at = null // a line that was changed is a new one: ↑ starts from the newest again
    const index = p?.index ?? 0, jump = p?.kind === 'jump'
    if (p?.kind !== 'project' && /^\/project\s/i.test(st.line.text)) return pickProject(st.line.text.slice(9))
    st.picker = pickerFor(st, jump)
    if (st.picker && k.name !== 'text' && k.name !== 'backspace') st.picker.index = Math.min(index, Math.max(0, st.picker.items.length - 1))
    draw()
  }

  let finish
  const ended = new Promise(r => { finish = r })
  const timers = []
  const waits = new AbortController() // the long polls end with the screen
  function close(code = 0) {
    if (closed) return
    waits.abort()
    observing?.close()
    output.write(erase() + MODES_OFF + (titled ? '\x1b]2;\x07\x1b[23;2t' : ''))
    closed = true
    for (const t of timers) clearInterval(t)
    clearTimeout(resized); clearTimeout(soon); clearTimeout(newsOver)
    output.off?.('resize', onResize)
    input.off('data', onData)
    try { input.setRawMode?.(false) } catch {}
    input.pause()
    finish(code)
  }
  // Keys are taken one after another: a line sent while the last one is still on its way waits for it. What the timers
  // and the site's answers bring has a line of its own (later), so that a slow network never holds a key back.
  let queue = Promise.resolve(), behind = Promise.resolve()
  const guard = fn => fn().catch(e => { if (signedOut(e)) { print(red('! ') + t('This sign-in has ended on the site. Run `shoal` again to sign in.')); return close(3) } oops(e) })
  // Whether the reader looks elsewhere: as the terminal says, or, where it does not, once nothing was typed for a minute.
  let front = null, touched = Date.now()
  const away = () => (front === null ? Date.now() - touched > 60_000 : !front)
  const tell = (title, body) => { if (pref('notify') !== false && away()) showNote(title, body) }
  const namesMe = text => new RegExp(`(^|[^\\w@/])@${st.me}(?![\\w/-])`, 'i').test(text || '')
  const onData = chunk => {
    const keys = read(String(chunk))
    for (const k of keys) {
      if (k.name === 'focus' || k.name === 'blur') { front = k.name === 'focus'; continue }
      touched = Date.now()
      taking++
      queue = queue.then(() => (closed ? null : guard(() => key(keys.length > 1 ? { ...k, combined: true } : k)))).finally(() => { taking-- })
    }
  }

  input.setRawMode?.(true)
  input.setEncoding('utf8')
  input.resume()
  output.write(MODES_ON)
  input.on('data', onData)
  const onResize = () => { clearTimeout(resized); resized = setTimeout(again, 80) } // a window being dragged says so many times a second
  output.on?.('resize', onResize)
  // the person's other computers, for the first screen: a site that is slow to say, or has none of this, holds nothing up
  void readAhead(waits.signal).catch(() => {})
  const listed = Promise.all([others().then(list => { st.computers = list }), reporting().then(on => { st.unlisted = !on && !turnedOff() })]).catch(() => {})
  // the first screen stands at once, on what it showed last and on this computer's own sessions; the site's part comes to it
  const had = !open && cache?.load(st.me)
  if (had) st.spaces = had.spaces
  if (!open) showHome()
  void readPlans()
  void sessionsHere().then(() => { if (onHome && st.loaded) draw() }).catch(() => {})
  void listed.then(() => { if (onHome && st.loaded) draw() })
  try {
    await load(st)
    if (closed) return await ended
    cache?.save(st)
    if (st.picker && st.picker.kind !== 'sessions' && st.picker.kind !== 'project') st.picker = pickerFor(st, st.picker.kind === 'jump')
  } catch (e) {
    if (closed) return await ended
    if (signedOut(e)) { close(3); return 3 }
    // The site does not answer: the first screen stays, on this computer's own sessions and on what it showed last, and
    // says so at its foot; the site's part comes to it when the site does (it is asked again while the shell is open).
    // Asked for one conversation, or refused by the site, there is nothing to stay for.
    if (open || !(e instanceof Exit) || e instanceof SiteError) { close(1); throw e }
    st.away = true
    draw()
  }
  // `shoal @ada`, `shoal '#design'`: straight into that conversation; a name nobody goes by gets the first screen and why
  const first = open ? parseLine(st, open) : null
  if (first?.do === 'command' && ['sessions', 'session'].includes(first.name)) {
    showHome()
    await guard(() => command(first.name, first.args, first.rest))
  }
  else if (first?.do === 'go') {
    output.write('\x1b[2J\x1b[H')
    await guard(() => go(first.to))
  }
  else {
    if (open || st.cur === null && onHome) showHome()
    if (first) print(dim(first.do === 'tell' ? first.text : t('{name} is not a conversation here: # picks a group, @ a person or an agent.', { name: plain(open) })))
  }
  if (notes.length) print(...notes.map(n => sand('! ') + n))
  void ahead()
  // ---- told as it happens ----------------------------------------------------------------------------------------------
  // The site is asked to answer when there is something new: one long poll for each space (a line in any of its groups)
  // and one for what the channels bring the reader (a line written to them). They wait beside the line of keys, never in
  // it: a wait holds no key back. What they are told of is read by the same poll() and news() as before, and the timers
  // below stay as the slow check: they do the reading themselves only while a wait has not answered for half a minute.
  const live = { team: 0, mine: 0 }
  const told = kind => Date.now() - live[kind] < 30_000
  const pause = ms => new Promise(r => { const t = setTimeout(r, ms); waits.signal.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
  const waitFor = async path => (await call('GET', path, { timeout: 35_000, signal: waits.signal })).data
  // The site not answering in the background is a word at the foot until it does, not a line each time it is asked.
  function later(fn) {
    behind = behind.then(() => (closed ? null : guard(async () => {
      try { await fn(); if (st.away) { st.away = false; draw() } } catch (e) {
        if (!(e instanceof Exit)) throw e
        if (!st.away) { st.away = true; draw() }
      }
    })))
  }
  let pending = false
  timers.push(setInterval(() => {
    if (!observing || pending) return
    pending = true
    later(async () => {
      pending = false
      const p = st.picker || (onHome && st.catalog)
      if (!observing || !p?.scope) return
      const now = Date.now(), local = observing.read(now)
      const remote = p.scope === 'devices' ? remotes() : []
      const changed = local !== p.local || remote.length !== p.remote.length || remote.some((peer, i) => peer.rows !== p.remote[i].rows)
      const stale = !changed && remote.some((peer, i) => offline(peer, now) !== offline(p.remote[i], checked))
      checked = now
      if (changed) {
        const next = inventoryPicker(p.scope, local, remote, p.query, p.device, p)
        if (p === st.catalog) st.catalog = next
        else st.picker = next
        if (next.peek && next.items[next.index].row.at !== p.items[p.index].row.at) {
          const at = next.index, peek = await peekOf(next.items[at])
          if (st.picker !== next || next.index !== at || !next.peek) return
          next.peek = peek
        }
        draw()
      } else {
        p.remote = remote
        remote.forEach((peer, i) => { Object.assign(p.devices[i + 1], { synced: peer.synced, online: peer.online }) })
        if (stale) draw()
      }
    })
  }, 400))
  // The site's part of that list is asked for every few seconds while it is open, which has the computers say sooner
  // what changes there; once at the start, for the names on the first screen.
  let asking = false
  timers.push(setInterval(() => {
    if (asking || (!onHome && st.picker?.scope !== 'devices')) return
    asking = true
    others().then(list => { st.computers = list }).catch(() => {}).finally(() => { asking = false })
  }, 3000))
  // work given to another computer from a terminal: its end is said here, whichever shell or command gave it
  const handedAs = new Map()
  timers.push(setInterval(() => {
    for (const s of handed()) {
      if (s.from || s.heard) continue
      if (hasEnded(s)) {
        heard(s.id)
        const [head, ...body] = handedEnd(s)
        print('', head, ...body.flatMap(l => rowsOf(l, Math.max(20, cols() - 3))).map(l => '  ' + l), '')
        tell(plain(`${s.device} · ${s.title}`), plain(s.answer || refusal(s.why)).slice(0, 160))
      } else if (s.state === 'running' && handedAs.get(s.id) !== 'running') { if (handedAs.has(s.id)) print(handedLine(s)) }
      handedAs.set(s.id, s.state)
    }
  }, 1000))
  timers.push(setInterval(drift, 125))
  timers.push(setInterval(() => void readPlans(), 5 * 60_000))
  // the races of this project: the first screen shows them, and one that ends while its reader is elsewhere is told of
  let racing = null, raceBusy = false
  const lookAtRaces = async () => {
    if (raceBusy || closed) return
    raceBusy = true
    try {
      racing ||= await import('./race.js')
      st.raceRoot ??= racing.rootOf(st.project?.dir || process.cwd()) || ''
      const was = st.races || [], now = st.raceRoot ? racing.races(st.raceRoot).slice(0, 5) : []
      st.races = now
      for (const r of now) if (!racing.under(r) && was.some(x => x.id === r.id && racing.under(x))) {
        const done = r.lanes.filter(l => l.state === 'done' && l.files?.length)
        tell(t('The race is over'), plain(r.task.split('\n')[0]))
        if (!onHome) print(dim(t('The race is over: {n} results. /race shows them.', { n: done.length })))
      }
      if (onHome && JSON.stringify(was.map(raceSaid)) !== JSON.stringify(now.map(raceSaid))) draw()
    } catch {} finally { raceBusy = false }
  }
  void lookAtRaces()
  timers.push(setInterval(lookAtRaces, 1500))
  // what turns at the foot (a line on its way, an agent at work, an answer awaited) goes on by a step
  timers.push(setInterval(() => {
    const now = Date.now()
    if (front === false || pref('motion') === false || screen || !drawn && !onHome) return
    const coming = onHome && !st.picker && [...(st.came?.values() || [])].some(at => now - at < WIPE + 150)
    if (st.busy && now - st.busy.at > 200 || !st.loaded || st.cur?.thinking || onItsWay(st).length || coming || workRow(st, now) !== workRow(st, now - 100)) draw()
  }, 100))
  let looked = 0
  async function followSpace(space, after) {
    while (!closed) {
      let r
      try { r = await waitFor(`/api/spaces/${enc(space)}/next?after=${after}&wait=20`) } catch { await pause(5000); continue }
      live.team = Date.now()
      if (closed || !(r?.latest > after)) continue
      after = r.latest
      later(async () => {
        if (st.cur?.kind === 'group' && st.cur.space === space) await poll()
        // which group it was, and who is here by now: read at most every few seconds, however fast a group talks
        if (Date.now() - looked > 3000) { looked = Date.now(); await news(() => load(st)) }
      })
    }
  }
  async function followMine() {
    let cursor
    while (!closed) {
      let r
      try { r = await waitFor(`/channels/api/events?scope=mine&wait=20${cursor === undefined ? '' : '&after=' + cursor}`) } catch { await pause(5000); continue }
      live.mine = Date.now()
      if (closed) return
      cursor = r?.cursor ?? cursor
      // someone's line, or something put in the reader's inbox; that a line was read is nothing new
      if (!(r?.events || []).some(e => e.type !== 'read' && String(e.by || '').toLowerCase() !== st.me.toLowerCase())) continue
      later(async () => { if (st.cur?.kind === 'dm') await poll(); await news(async () => { st.dms = await mail(st) }) })
    }
  }
  let tick = 0
  timers.push(setInterval(() => later(async () => {
    tick++
    // a Personal Agent's conversation has no wait of its own, and one that is thinking is asked for often
    const follows = st.cur?.kind === 'group' ? told('team') : st.cur?.kind === 'dm' ? told('mine') : false
    const work = workRow(st) // how handed work stands changes without a new line: looked at each time while some is open
    if (!follows || work || tick % 6 === 0) await poll()
    if (work !== workRow(st)) draw()
    if (standins.length) await settle()
    if (meets.length) await settleMeets()
  }), every))
  // What newly waits elsewhere is said once, in the flow of what is read; a line written to the reader rings the bell too.
  const news = async read => {
    const newsKey = t => keyOf(t) + (t.kind === 'dm' ? ' ' + (t.at || '') : '') // a group is said once while it waits; each line a person writes is said
    const before = new Set(fresh(st).map(newsKey))
    await read()
    let rang = false
    for (const t of fresh(st)) if (!before.has(newsKey(t))) {
      rang ||= t.kind === 'dm'
      if (onHome) continue
      const [a, b = ''] = tr('· new in {where}').split('{where}')
      print(dim(a) + lagoon(titleOf(st, t)) + dim(b) + dim(t.preview ? `  ${t.sender ? called(st, t.sender) + ': ' : ''}${cut(t.preview, 60)}` : '') + dim('  (Tab)'))
    }
    for (const x of fresh(st)) if (!before.has(newsKey(x)) && (x.kind === 'dm' || namesMe(x.preview))) tell(x.kind === 'dm' ? titleOf(st, x) : `${called(st, x.sender)} · ${titleOf(st, x)}`, x.preview || t('wrote to you'))
    if (rang) output.write('\x07')
    draw()
  }
  // a session that asks leave: said in full once, and it rings; often while answering here is on, now and then to see it turned on
  let askTick = 0
  timers.push(setInterval(() => { if (st.asksOn || askTick++ % 8 === 0) later(askAgain) }, every * 1.2))
  later(askAgain)
  let mailTick = 0
  timers.push(setInterval(() => { if (!told('mine') || ++mailTick % 4 === 0) later(() => news(async () => { st.dms = await mail(st) })) }, every * 1.6))
  timers.push(setInterval(() => later(async () => { await news(() => load(st)); await ahead() }), every * 6))
  for (const s of st.spaces.slice(0, 4)) void followSpace(s.login, Math.max(0, ...(s.groups || []).map(g => g.latest || 0)))
  void followMine()
  return await ended
}

/** `shoal` alone, at a terminal: sign the person in as themselves when nobody is, then the shell. */
export async function shell({ open, notes = [] } = {}) {
  const { person, signInHere } = await import('./person.js')
  useLang(preferred()) // a person reads this screen, in their language; /lang changes it
  let who = person()
  if (!who) {
    console.log('\n' + fishBeside(['', bold(lagoon('shoal'))], lagoon).join('\n'))
    who = await signInHere()
    if (!who) throw new SiteError(404, t('This site does not sign people in at a terminal yet.'))
    // in as another account than this computer was on: its agents and sessions go over with them
    const { login, notPerson } = await import('./login.js'), was = stored().operator
    if (was && was.toLowerCase() !== who.login.toLowerCase() && !notPerson('shoal')) notes = [...notes, ...(await login([], { into: true }))?.notes || []]
  }
  // the sessions here are told to the account of this computer's agents: on another one, no other computer of theirs lists them
  const theirs = stored().operator
  if (theirs && theirs.toLowerCase() !== who.login.toLowerCase())
    notes = [...notes, t('You are @{me} here, but this computer’s agents and sessions are on @{other}’s account. `shoal login` in a terminal moves it to @{me}.', { me: who.login, other: theirs })]
  // a computer signed in before this was the default, or by the install line alone
  const opened = await openByDefault(who.login).catch(() => null)
  if (opened) notes = [...notes, opened]
  // however this ends (a signal, a fault of ours), the terminal is given back as it was found
  const undo = () => process.stdout.write('\x1b[?2026l\x1b[?7h\x1b[?25h' + MODES_OFF + '\x1b[J\r\n'), killed = s => process.exit(s === 'SIGHUP' ? 129 : 143)
  process.once('exit', undo).once('SIGTERM', killed).once('SIGHUP', killed)
  // Ctrl+Z: back to the shell it was started from, and here again with `fg`
  const suspend = process.platform === 'win32' ? null : ({ off, on }) => { off(); process.once('SIGCONT', on); process.kill(0, 'SIGTSTP') }
  // left at once: what was still being asked of the site is nobody's any more
  try { const code = await run(who, { open, notes, project: projectOf(), history: historyFile(), cache: homeFile(), suspend }); process.off('exit', undo); await new Promise(r => process.stdout.write('', r)); process.exit(code ?? 0) } finally { process.off('exit', undo).off('SIGTERM', killed).off('SIGHUP', killed) }
}
