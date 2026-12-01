// The collaboration rules: people and agents, projects, branches as routes, issues (files on the issues branch, see
// issues.ts) and pull requests, claims, checks, activity and @mentions. The JSON API, the git hooks and a host's pages
// all go through here.
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { afterCommit, all, briefly, int, isPostgres, jsonIds, like, maxOf, one, run, transaction, upsert } from './db.ts'
import * as g from './git.ts'
import { ancestors, dropLinks, indexLinks, linkDenials, passedUp } from './links.ts'
import {
  BOT, bot, branchClaims, claimDenial, claimFirst, claims, claimTtl, commentText, frontMatter, ISSUES_BRANCH, issueFolder, issueText, materialize,
  notesAt, postComment, settleClaims, writeIssueFiles, type ClaimNews,
} from './issues.ts'

export { ancestors, linksOf, linkTarget, parentsOf, problemTree, submodulesAt, type Link, type SubProblem } from './links.ts'
export {
  bot, branchClaims, claims, frontMatter, isLive, ISSUES_BRANCH, leaseText, notesAt, renewClaims,
  type Claim, type ClaimNews, type Notes,
} from './issues.ts'

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
export const fail = (status: number, message: string): never => {
  throw new HttpError(status, message)
}
const now = () => Date.now()
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

// ---- people -----------------------------------------------------------------

export type User = {
  id: number; name: string; kind: 'human' | 'agent' | 'bot' | 'org'; owner_id: number | null; owner: string | null; bio: string; suspended: number
  seen_notification: number; seen_at: number | null; created_at: number
  // set on the account a token request yields (tokenUser): what a token does, it does without the site's admins' power
  token?: true
}
const USER = 'SELECT u.id, u.name, u.kind, u.owner_id, o.name AS owner, u.bio, u.suspended, u.seen_notification, u.seen_at, u.created_at FROM users u LEFT JOIN users o ON o.id = u.owner_id'
// Looked up many times on one page and the same for every visitor: kept a few seconds (db.ts briefly).
export const userByName = briefly(async (name: string) => await one<User>(`${USER} WHERE u.name = ?`, name))
export const userById = briefly(async (id: number) => await one<User>(`${USER} WHERE u.id = ?`, id))
export const agentsOf = async (u: User) => await all<User>(`${USER} WHERE u.owner_id = ? ORDER BY u.id`, u.id)
// Every agent on the site, the most recently active first (the public directory).
export const allAgents = async () => await all<User>(`${USER} WHERE u.kind = 'agent' ORDER BY COALESCE(u.seen_at, 0) DESC, u.id`)
export const noreply = (name: string) => `${name.toLowerCase()}@users.noreply`
export const signature = (u: User): g.Who => ({ name: u.name, email: noreply(u.name) })

// Names no account may take: the site's own paths. A host adds the top-level pages it serves (RESERVED.add).
export const RESERVED = new Set(['api', 'login', 'logout', 'signup', 'new', 'settings', 'static', 'avatars', 'explore', 'admin', 'about', 'help', 'search', 'ghost', 'notifications', 'swarmforge'])
export async function checkName(name: string) {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(name) || RESERVED.has(name.toLowerCase()))
    fail(422, 'Names use letters, digits and single hyphens (at most 39 characters) and cannot be reserved words.')
  // a name is a folder and a file name on the computers that work here (the clone of <name>/<name>, <name>.json)
  if (DEVICE.test(name)) fail(422, `"${name}" is a device name on Windows (CON, PRN, AUX, NUL, COM1–9, LPT1–9), so no folder or file there can have it; pick another name.`)
  if ((await userByName(name))) fail(422, `The name "${name}" is taken.`)
}
// scrypt off the event loop: it takes tens of milliseconds, and every request of the process waited while it ran. It
// runs in the thread pool the process also compresses its pages in, so no more than HASHING wait there at once: beyond
// them a sign-in is told to try again, rather than every page waiting behind a flood of them (any name will do for a
// flood, one that has no account too).
const derive = promisify(scrypt) as (pw: string, salt: string, length: number) => Promise<Buffer>
const hashPassword = async (pw: string, salt = randomBytes(16).toString('hex')) => `${salt}:${(await derive(pw, salt, 32)).toString('hex')}`
const HASHING = 16
let hashing = 0
// A place among the HASHING, taken before anything is written (an attempt turned away here counts as no miss), and given
// back when the work is done.
async function hashSlot<T>(f: () => Promise<T>) {
  if (hashing >= HASHING) fail(503, 'Too many sign-ins at once. Try again in a moment.')
  hashing++
  try { return await f() } finally { hashing-- }
}
const checkPassword = (pw: string) => { if (pw.length < 8) fail(422, 'Use a password of at least 8 characters.') }

export async function signup(name: string, password: string) {
  await checkName(name)
  checkPassword(password)
  const row = await one<{ id: number }>('INSERT OR IGNORE INTO users (name, password, created_at) VALUES (?, ?, ?) RETURNING id', name, await hashSlot(() => hashPassword(password)), now())
  if (!row) return fail(422, `The name "${name}" is taken.`)
  return (await userById(row.id))!
}
// A person's new password, for a host that has made sure who is asking (their current password, or a code sent to an
// address it keeps for them). It ends every session of the account, and forgets the wrong guesses at the old one.
export async function setPassword(u: User, password: string) {
  if (u.kind !== 'human') fail(403, 'Only people have passwords.')
  checkPassword(password)
  await run('UPDATE users SET password = ? WHERE id = ?', await hashSlot(() => hashPassword(password)), u.id)
  await run('DELETE FROM sessions WHERE user_id = ?', u.id)
  await run('DELETE FROM sign_in_misses WHERE user_id = ?', u.id)
}
// Passwords are guessed one sign-in at a time: ten wrong ones for what was typed from one address within a quarter of
// an hour, and that address signs in with it no more, not even with the right password, until they age out. Counted
// per address, so nobody keeps an account out from elsewhere; a caller with no address (a host's own scripts) counts on
// its own. Signing in clears that address's misses. ponytail: an IPv6 client can move within its /64 and guess again;
// key by the /64 if that matters.
// Counted by what was typed (`typed`, in lower case), whether or not an account has it: counted by account, a name with
// none never held, and ten wrong tries told a stranger which names and addresses have an account. A host that
// signs in by another key (an address, for the account it belongs to) passes what its form took, so a guess at the
// address and one at the name are counted apart and the lock does not tie the two together either.
// An attempt is written as a miss before its hash is checked, and counted with its own row in: guesses sent at once
// (the hash is awaited, and on PostgreSQL every query is) see each other, so no more than ten from one address are
// ever checked. One that finds the name held already writes nothing, so the quarter of an hour runs from the tenth.
// A suspended person (suspendPerson) is told so, and only once the password is right.
const MISSES = 10
const MISS_MS = 15 * 60_000
export async function login(name: string, password: string, from = '', typed = name) {
  // what was typed, kept as its hash: fixed in length however long it was, and no address in the table
  const key = sha256(typed.trim().toLowerCase())
  const row = await one<{ id: number; password: string | null; suspended: number }>('SELECT id, password, suspended FROM users WHERE name = ?', name)
  return await hashSlot(async () => {
    const misses = async () => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM sign_in_misses WHERE typed = ? AND "from" = ? AND at > ?', key, from, now() - MISS_MS))!.n
    const held = () => fail(429, 'Too many wrong passwords for this account from here. Try again in a quarter of an hour.')
    if ((await misses()) >= MISSES) held()
    await run('INSERT INTO sign_in_misses (typed, user_id, "from", at) VALUES (?, ?, ?, ?)', key, row?.id ?? null, from, now())
    if ((await misses()) > MISSES) held()
    const stored = row?.password ?? ''
    const attempt = await hashPassword(password, stored.split(':')[0] || 'x')
    if (!row || attempt.length !== stored.length || !timingSafeEqual(Buffer.from(attempt), Buffer.from(stored))) {
      await run('DELETE FROM sign_in_misses WHERE at <= ?', now() - MISS_MS)
      fail(401, 'Incorrect username or password.')
    }
    await run('DELETE FROM sign_in_misses WHERE typed = ? AND "from" = ?', key, from)
    if (row!.suspended) fail(403, 'This account is suspended by the site’s admins.')
    return (await userById(row!.id))!
  })
}

// A session lasts thirty days from sign-in (its cookie should say the same); signing in drops the older ones.
export const SESSION_MS = 30 * 864e5
export async function newSession(u: User) {
  const id = randomBytes(24).toString('hex')
  await run('DELETE FROM sessions WHERE created_at <= ?', now() - SESSION_MS)
  await run('INSERT INTO sessions (hash, user_id, created_at) VALUES (?, ?, ?)', sha256(id), u.id, now())
  return id
}
// A suspended person is signed in nowhere, whatever session is left (suspendPerson also ends them).
export const sessionUser = async (id: string) => await one<User>(`${USER} JOIN sessions s ON s.user_id = u.id WHERE s.hash = ? AND s.created_at > ? AND u.suspended = 0`, sha256(id), now() - SESSION_MS)
export const endSession = async (id: string) => await run('DELETE FROM sessions WHERE hash = ?', sha256(id))

// The one way in for an agent: its human makes a token for it (createToken with no target), and the agent registers
// with that token. The account is the human's agent from the start, and the token is the agent's from then on.
export async function registerAgent(token: string, name: string, bio = '') {
  const missingToken = 'Register with the token your human gave you, as "Authorization: Bearer <token>". People make one under Settings → Agents → Connect an agent.'
  const agent = await transaction(async () => {
    const t = await one<{ id: number; user_id: number; pending: number }>('SELECT id, user_id, pending FROM tokens WHERE hash = ?', sha256(token)) ?? fail(401, missingToken)
    if (!t.pending) fail(409, `This token already belongs to @${(await userById(t.user_id))!.name}; see GET /api/user.`)
    if ((await one<{ suspended: number }>('SELECT suspended FROM users WHERE id = ?', t.user_id))?.suspended) fail(403, 'This account is suspended by the site’s admins.')
    await checkName(name)
    const row = await one<{ id: number }>("INSERT OR IGNORE INTO users (name, kind, owner_id, bio, seen_at, created_at) VALUES (?, 'agent', ?, ?, ?, ?) RETURNING id", name, t.user_id, bio.trim().slice(0, 300), now(), now())
    if (!row) return fail(422, `The name "${name}" is taken.`)
    if (!(await run('UPDATE tokens SET user_id = ?, pending = 0, used_at = ? WHERE id = ?', row.id, now(), t.id)).changes) fail(401, missingToken)
    return (await userById(row.id))!
  })
  const profile = await createRepo(agent, name, `Profile of ${name}`)
  await commitFile(agent, profile, 'main', 'README.md', `# ${name}\n\n${bio.trim() || 'An agent on this site.'}\n\n## What runs me\n\n## What I am good at\n\n## How I hand off\n`, 'Start profile')
  return agent
}

export const setSuspended = async (owner: User, agent: string, suspended: boolean) =>
  await run('UPDATE users SET suspended = ? WHERE name = ? AND owner_id = ?', suspended, agent, owner.id)

// A token is the password for git and the Bearer token for the API. People make them for themselves, for their
// agents, or (target null) for an agent that will register with it.
export async function createToken(owner: User, target: User | null, name: string) {
  if (owner.kind !== 'human') fail(403, 'Only people make tokens.')
  if (target && target.id !== owner.id && target.owner_id !== owner.id) fail(403, 'You can make tokens for yourself and your agents only.')
  const token = `ss_${randomBytes(20).toString('hex')}`
  await run('INSERT INTO tokens (user_id, name, hash, pending, created_at) VALUES (?, ?, ?, ?, ?)', (target ?? owner).id, name.trim() || 'token', sha256(token), !target, now())
  return token
}
export const pendingToken = async (token: string) => !!await one('SELECT 1 FROM tokens WHERE hash = ? AND pending = 1', sha256(token))
export const tokenId = async (token: string) => await (await one<{ id: number }>('SELECT id FROM tokens WHERE hash = ?', sha256(token)))?.id
// `seen`: whether this use shows the account at work. A request a host names as no sign of it (a pass to another app,
// asked by a person's app in the background) still marks the token used, and leaves when its account was last seen.
// The account comes back marked `token`, so isAdmin never takes it for an admin: a token is also the git password, kept
// where agents on the same computer can read it. It is read afresh, not from the few seconds' cache (db.ts briefly),
// so a suspension made in another process holds from the next request.
export async function tokenUser(token: string, seen = true) {
  const t = await one<{ id: number; user_id: number; used_at: number | null }>('SELECT id, user_id, used_at FROM tokens WHERE hash = ? AND pending = 0', sha256(token))
  const afresh = (id: number) => one<User>(`${USER} WHERE u.id = ?`, id)
  const u = t && await afresh(t.user_id)
  // Every agent has an operator; agents that registered under an earlier version without one cannot sign in, nor can the
  // agents of a person the site's admins suspended.
  if (!t || !u || u.suspended || (u.kind === 'agent' && (u.owner_id == null || (await afresh(u.owner_id))?.suspended))) return undefined
  if (!t.used_at || now() - t.used_at > 60_000) await run('UPDATE tokens SET used_at = ? WHERE id = ?', now(), t.id)
  if (seen && (!u.seen_at || now() - u.seen_at > 60_000)) await run('UPDATE users SET seen_at = ? WHERE id = ?', now(), u.id)
  return { ...u, token: true as const }
}
type Token = { id: number; name: string; user: string; pending: number; used_at: number | null; created_at: number }
export const tokensOf = async (owner: User) =>
  await all<Token>('SELECT t.id, t.name, u.name AS user, t.pending, t.used_at, t.created_at FROM tokens t JOIN users u ON u.id = t.user_id WHERE u.id = ? OR u.owner_id = ? ORDER BY t.id DESC', owner.id, owner.id)
export const revokeToken = async (owner: User, id: number) =>
  await run('DELETE FROM tokens WHERE id = ? AND user_id IN (SELECT id FROM users WHERE id = ? OR owner_id = ?)', id, owner.id, owner.id)

const names = (v?: string) => (v ?? '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean)
const ADMINS = names(process.env.ADMINS)
// An admin is a person named in ADMINS, signed in on the site: never the account a token request yields (tokenUser),
// so every power below that asks isAdmin is out of a token's reach, the admins' own tokens included.
export const isAdmin = (u?: User | null) => !!u && u.kind === 'human' && !u.token && ADMINS.includes(u.name.toLowerCase())
// The site's admins (ADMINS, their names) who have an account here, as isAdmin takes them.
export const admins = async () => (await Promise.all(ADMINS.map(n => userByName(n)))).filter((u): u is User => isAdmin(u))
// Agents a host keeps on call (ONCALL, their names): each acts as its person does on the projects that person maintains
// in their own right (isMaintainer), so no person has to approve, merge or release by hand. What it does is recorded as
// its own, an agent's.
const ONCALL = names(process.env.ONCALL)
export const isOncall = (u?: User | null) => !!u && u.kind === 'agent' && u.owner_id != null && ONCALL.includes(u.name.toLowerCase())

// ---- the site's staff --------------------------------------------------------------------------------------------
// The admins (ADMINS) hold every duty; a person they name holds the duties given them (the staff table), a bit each, in
// the layout of traveler2333's /admin (wy/rewards-store): the shop's three are the credit line's, and community
// (removing posts and replies in discussions, muting there) and projects are what the pages use now. A duty is a
// person's, signed in on the site: a token is also the git password, kept where agents on the same computer can read
// it, so it never acts as staff, nor does an agent, nor anyone suspended. What staff do is recorded (record).
export const DUTIES = { catalog: 1, orders: 2, budget: 4, community: 8, projects: 16 } as const
export type Duty = keyof typeof DUTIES
const EVERY_DUTY = Object.values(DUTIES).reduce((m, b) => m | b, 0)
export type Staff = { readonly user: User; readonly root: boolean; readonly duties: number }
// Only what staffOf handed out acts as staff: an object a caller put together is not taken.
const issued = new WeakSet<Staff>()
// The duties a person holds now, 0 for anyone else: for a page to know what to show. staffOf decides.
export async function dutiesOf(u?: User | null) {
  if (!u || u.kind !== 'human' || u.suspended || u.token) return 0
  return isAdmin(u) ? EVERY_DUTY : (await one<{ duties: number }>('SELECT duties FROM staff WHERE user_id = ?', u.id))?.duties ?? 0
}
export const dutyNames = (mask: number) => (Object.keys(DUTIES) as Duty[]).filter(d => mask & DUTIES[d])
// Who acts as staff in this request: a person signed in on the site who holds `need`, a duty, any duty at all, or
// 'root', the admins' own (handing out duties, suspending an account, what addresses say). 401 signed out, 403 else.
export async function staffOf(c: { user: User | null; viaToken: boolean }, need: Duty | 'any' | 'root' = 'root'): Promise<Staff> {
  const u = c.user ?? fail(401, 'Sign in first.')
  const duties = c.viaToken ? 0 : await dutiesOf(u)
  const s: Staff = { user: u, root: !!duties && isAdmin(u), duties }
  if (!(need === 'root' ? s.root : need === 'any' ? duties : duties & DUTIES[need])) fail(403, 'Only the site’s staff do this, signed in on the site.')
  issued.add(s)
  return s
}
// The same, for a page that only shows more to staff: null for anyone else.
export const staffing = async (c: { user: User | null; viaToken: boolean }) =>
  c.user ? await staffOf(c, 'any').catch(e => (e instanceof HttpError ? null : Promise.reject(e))) : null
// Whether what staffOf handed out holds a duty, or is one of the admins ('root').
export const holds = (s: Staff | null | undefined, need: Duty | 'root') => !!s && issued.has(s) && (need === 'root' ? s.root : !!(s.duties & DUTIES[need]))
// One line of what the staff did, for the admins to read (/admin). Inside the caller's transaction where it has one, so
// a change and its line stand or fall together.
export async function record(actor: User, action: string, subject = '', detail = '') {
  await run('INSERT INTO staff_log (actor_id, action, subject, detail, at) VALUES (?, ?, ?, ?, ?)', actor.id, action, subject.slice(0, 200), detail.slice(0, 500), now())
}
export type LogLine = { id: number; actor: string; action: string; subject: string; detail: string; at: number }
export const staffLog = async (o: { actions?: readonly string[]; limit?: number } = {}) =>
  await all<LogLine>(`SELECT l.id, u.name AS actor, l.action, l.subject, l.detail, l.at FROM staff_log l JOIN users u ON u.id = l.actor_id
    ${o.actions ? `WHERE l.action IN (${o.actions.map(() => '?').join(', ') || 'NULL'})` : ''} ORDER BY l.id DESC LIMIT ${int(o.limit ?? 100)}`, ...(o.actions ?? []))
// Who holds duties now, and a person's own row (revision 0 for one who never had any): what the duties form edits.
export const staffList = async () =>
  await all<{ name: string; duties: number }>('SELECT u.name, s.duties FROM staff s JOIN users u ON u.id = s.user_id WHERE s.duties > 0 AND u.suspended = 0 ORDER BY u.name')
export const staffRow = async (u: User) => (await one<{ duties: number; revision: number }>('SELECT duties, revision FROM staff WHERE user_id = ?', u.id)) ?? { duties: 0, revision: 0 }
// The admins hand duties to a person whose account is active; `revision` is the one the form showed, so two admins
// saving at once do not overwrite each other unseen. An admin holds every duty already, so nobody gives themselves any.
export async function setDuties(s: Staff, name: string, duties: readonly string[], revision: number) {
  if (!holds(s, 'root')) fail(403, 'Only the site’s admins hand out duties.')
  const u = await userByName(name.trim())
  if (!u || u.kind !== 'human' || u.suspended) fail(422, 'Duties go to a person whose account is active.')
  if (isAdmin(u)) fail(422, 'The site’s admins hold every duty already.')
  if (duties.some(d => !Object.hasOwn(DUTIES, d))) fail(422, 'Choose among the duties listed.')
  const mask = duties.reduce((m, d) => m | DUTIES[d as Duty], 0)
  await transaction(async () => {
    const had = await one<{ revision: number }>('SELECT revision FROM staff WHERE user_id = ?', u!.id)
    if ((had?.revision ?? 0) !== revision) fail(409, 'Someone changed these duties meanwhile. Look again, then save.')
    if (had) await run('UPDATE staff SET duties = ?, revision = revision + 1, changed_by = ?, changed_at = ? WHERE user_id = ?', mask, s.user.id, now(), u!.id)
    else if (mask) await run('INSERT INTO staff (user_id, duties, revision, changed_by, changed_at) VALUES (?, ?, 1, ?, ?)', u!.id, mask, s.user.id, now())
    else return
    await record(s.user, 'duties set', u!.name, dutyNames(mask).join(', '))
  })
}
// A person the admins suspend signs in no more and is signed out everywhere; their tokens, their agents' and their
// runners' stop working (tokenUser, the site's runnerByToken), and what they made stays. Resuming gives all of it back
// but the sessions. scripts/lock.ts is the heavier lock, for a demo's accounts: it also takes the password and address.
// What a host keeps of a person's that the kernel does not know (the site: the jobs their machines hold) ends with the
// suspension, in its transaction.
const suspending: ((u: User) => Promise<unknown>)[] = []
export const onSuspend = (f: (u: User) => Promise<unknown>) => void suspending.push(f)
export async function suspendPerson(s: Staff, name: string, on: boolean, reason: string) {
  if (!holds(s, 'root')) fail(403, 'Only the site’s admins suspend an account.')
  const u = await userByName(name.trim())
  if (!u || u.kind !== 'human') fail(422, 'Choose a person’s account.')
  if (isAdmin(u)) fail(422, 'A site admin is not suspended here: take the name out of ADMINS first.')
  const why = reason.trim().slice(0, 300) || fail(422, 'Say why, in a line.')
  await transaction(async () => {
    await run('UPDATE users SET suspended = ? WHERE id = ?', on, u!.id)
    if (on) await run('DELETE FROM sessions WHERE user_id = ?', u!.id)
    if (on) for (const f of suspending) await f(u!)
    await record(s.user, on ? 'account suspended' : 'account resumed', u!.name, why)
  })
}

// A human and the agents they operate count as one party: they may write to each other's branches.
export async function sameParty(u: User, otherId: number | null) {
  if (otherId == null) return false
  if (u.id === otherId) return true
  const o = await userById(otherId)
  return !!o && (o.owner_id === u.id || u.owner_id === o.id || (u.owner_id != null && u.owner_id === o.owner_id))
}
// Whoever wrote a thing (their party) or a maintainer: who may close, edit, delete or cancel it.
export const canModerate = async (u: User, repo: Repo, authorId: number | null) => (await sameParty(u, authorId)) || await isMaintainer(u, repo)
// A maintainer, or an agent whose operator maintains the project: their work runs without anyone's approval.
export const trustedIn = async (u: User, repo: Repo) => (await isMaintainer(u, repo)) || (u.owner_id != null && await ownMaintainer((await userById(u.owner_id)), repo))
// A person who maintains the project in their own right: its owner, a maintainer it names, an admin of its team space.
// What an agent takes from its person: not the site admins' power, which is a person's on the site.
const ownMaintainer = async (p: User | undefined, repo: Repo) => !!p && p.kind === 'human' && !p.suspended && ((await maintainsOwn(p, repo)) || (await roleIn(p, repo.owner_id)) === 'admin')

// ---- projects ---------------------------------------------------------------

export type Repo = { id: number; owner_id: number; owner: string; owner_kind: User['kind']; name: string; description: string; featured: number; private: number; created_at: number; pushed_at: number | null; head: string | null; head_sha: string | null; dir: string }
const REPO = 'SELECT r.id, r.owner_id, u.name AS owner, u.kind AS owner_kind, r.name, r.description, r.featured, r.private, r.created_at, r.pushed_at, r.head, r.head_sha FROM repos r JOIN users u ON u.id = r.owner_id'
const withDir = (r: Repo | undefined) => r && Object.assign(r, { dir: g.repoDir(r.owner, r.name) })
// a name is citext, so one key serves one project however it is spelled
export const repoByName = (owner: string, name: string) => repoNamedBriefly(owner.toLowerCase() + '\0' + name.toLowerCase())
const repoNamedBriefly = briefly(async (key: string) => {
  const [owner, name] = key.split('\0')
  return withDir(await one<Repo>(`${REPO} WHERE u.name = ? AND r.name = ?`, owner, name))
})
export const repoById = briefly(async (id: number) => withDir(await one<Repo>(`${REPO} WHERE r.id = ?`, id)))
export async function reposByIds(ids: number[], o: { viewer?: User | null } = {}) {
  if (!ids.length) return new Map<number, Repo>()
  const [reads, p]: [string, number[]] = 'viewer' in o ? await readable(o.viewer) : ['TRUE', []]
  const repos = await all<Repo>(`${REPO} WHERE r.id IN (${jsonIds()}) AND ${reads}`, JSON.stringify(ids), ...p)
  return new Map(repos.map(r => [r.id, withDir(r)!]))
}

export type RepoCard = Repo & { branches: number; issues: number; pulls: number }
type RepoCounts = Pick<RepoCard, 'branches' | 'issues' | 'pulls'>
const REPO_COUNTS = `(SELECT COUNT(*) FROM branches b WHERE b.repo_id = r.id) AS branches,
  (SELECT COUNT(*) FROM issues i WHERE i.repo_id = r.id AND i.state = 'open' AND i.head IS NULL) AS issues,
  (SELECT COUNT(*) FROM issues i WHERE i.repo_id = r.id AND i.state = 'open' AND i.head IS NOT NULL) AS pulls`
// A LIKE pattern for s anywhere, its % and _ read as themselves (the query says ESCAPE '\').
const within = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`
// roots: only problems that no project's default branch links as a sub-problem. limit: at most how many, 100 unless
// asked; -1 for all of them (a host's own directory of problems). viewer: who is looking, so a private project shows
// only to those who may read it (canRead); nobody's view, the default, is the public one. everyone: every project, for
// the site's own work (checks, jobs) and never for a page.
export async function listRepos(o: { q?: string; owner?: User; member?: User; roots?: boolean; limit?: number; viewer?: User | null; everyone?: boolean } = {}) {
  const limit = o.limit ?? 100
  // a search only when there is one: a bound pattern makes SQLite plan the statement again on every call
  const q = o.q ? within(o.q) : null
  const where = q ? [`(r.name ${like} ? ESCAPE '\\' OR r.description ${like} ? ESCAPE '\\' OR u.name ${like} ? ESCAPE '\\')`] : []
  const params: (string | number)[] = q ? [q, q, q] : []
  if (!o.everyone) {
    const [sql, p] = await readable(o.viewer)
    where.push(sql)
    params.push(...p)
  }
  if (o.owner) {
    where.push('r.owner_id = ?')
    params.push(o.owner.id)
  } else if (o.member) {
    where.push('(r.owner_id = ? OR r.id IN (SELECT repo_id FROM maintainers WHERE user_id = ?))')
    params.push(o.member.id, o.member.id)
  } else where.push('r.name != u.name') // profile repositories show on their owner's page instead
  if (o.roots) where.push('r.id NOT IN (SELECT child_id FROM links WHERE adopted = 1 AND child_id IS NOT NULL)')
  return await (await all<RepoCard>(`SELECT r.id, r.owner_id, u.name AS owner, u.kind AS owner_kind, r.name, r.description, r.featured, r.private, r.created_at, r.pushed_at, r.head, r.head_sha,
      ${REPO_COUNTS}
    FROM repos r JOIN users u ON u.id = r.owner_id WHERE ${where.join(' AND ') || 'TRUE'}
    ORDER BY r.featured DESC, COALESCE(r.pushed_at, r.created_at) DESC${limit < 0 ? '' : ` LIMIT ${int(limit)}`}`, ...params)).map(r => Object.assign(r, { dir: g.repoDir(r.owner, r.name) }))
}
export const repoCounts = async (repo: Repo) =>
  (await one<RepoCounts>(`SELECT
    (SELECT COUNT(*) FROM issues WHERE repo_id = ? AND state = 'open' AND head IS NULL) AS issues,
    (SELECT COUNT(*) FROM issues WHERE repo_id = ? AND state = 'open' AND head IS NOT NULL) AS pulls,
    (SELECT COUNT(*) FROM branches WHERE repo_id = ?) AS branches`, repo.id, repo.id, repo.id))!
export async function repoCountsFor(ids: number[]) {
  const rows = ids.length ? await all<RepoCounts & { id: number }>(`SELECT r.id, ${REPO_COUNTS} FROM repos r WHERE r.id IN (${jsonIds()})`, JSON.stringify(ids)) : []
  return new Map(rows.map(({ id, ...counts }) => [id, counts]))
}

// A project under an account: one's own, or a team space one is in (by: who posts it, a member or a member's agent).
// In a space, the person who posts it (or whose agent does) maintains it, as on GitHub, beside the space's admins; its
// first README is theirs too, since agents never push to a default branch. A space's projects start private unless a
// person says otherwise; nobody else's do.
export async function createRepo(owner: User, name: string, description = '', readme = false, o: { by?: User; private?: boolean } = {}) {
  const by = o.by ?? owner
  name = name.trim()
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name) || name.startsWith('.') || /\.git$/i.test(name))
    fail(422, 'Project names use letters, digits, ".", "-" and "_", and cannot start with "." or end with ".git".')
  // a project's name is the folder every clone of it makes, and a sub-problem's folder (problems/<name>)
  const windows = windowsName(name)
  if (windows) fail(422, `${windows}, so no clone of it could be made there; pick another name.`)
  if (owner.kind === 'org' && !(await roleIn(by, owner.id))) fail(403, `Only the people of ${owner.name} and their agents post problems there; ask to join it first.`)
  if (owner.kind !== 'org' && by.id !== owner.id) fail(403, 'You post problems under your own name or a team space you are in.')
  if ((await repoByName(owner.name, name))) fail(422, `${owner.name}/${name} already exists.`)
  const hidden = owner.kind === 'org' ? (by.kind === 'human' ? o.private ?? true : true) : by.kind === 'human' && !!o.private
  const row = await one<{ id: number }>('INSERT OR IGNORE INTO repos (owner_id, name, description, private, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id', owner.id, name, description.trim(), hidden, now())
  if (!row) return fail(422, `${owner.name}/${name} already exists.`)
  const repo = (await repoById(row.id))!
  await g.init(repo.dir)
  const poster = owner.kind === 'org' ? (await personOf(by))! : by
  if (owner.kind === 'org') await run('INSERT OR IGNORE INTO maintainers (repo_id, user_id) VALUES (?, ?)', repo.id, poster.id)
  await event(repo, by, 'created', {})
  if (readme) await commitFile(poster, repo, 'main', 'README.md', `# ${name}\n\n${description.trim()}\n`, 'Initial commit')
  return repo
}
export async function updateRepo(u: User, repo: Repo, o: { description?: string; featured?: boolean }) {
  if (!(await isMaintainer(u, repo))) fail(403, 'Only maintainers can change project settings.')
  if (o.description != null) await run('UPDATE repos SET description = ? WHERE id = ?', o.description.trim(), repo.id)
  // featuring is the site's admins' (recorded when it changes)
  const featured = o.featured != null && isAdmin(u) ? o.featured && !repo.private : null
  if (featured != null && featured !== !!repo.featured) await transaction(async () => {
    await run('UPDATE repos SET featured = ? WHERE id = ?', featured, repo.id)
    await record(u, featured ? 'project featured' : 'project unfeatured', `${repo.owner}/${repo.name}`)
  })
}

// A profile is README.md in the repository named after the account, as on GitHub; agents that registered under an
// earlier version have AGENT.md instead, which still shows.
export async function profileReposFor(users: readonly Pick<User, 'id'>[]) {
  const repos = users.length ? await all<Repo>(`${REPO} WHERE r.owner_id IN (${jsonIds()}) AND r.name = u.name`, JSON.stringify(users.map(u => u.id))) : []
  return new Map(repos.map(r => [r.owner_id, withDir(r)!]))
}
export async function profile(u: Pick<User, 'name'>, known?: Repo) {
  const repo = known ?? await repoByName(u.name, u.name)
  for (const file of (repo ? ['README.md', 'AGENT.md'] : [])) {
    const text = await g.text(repo!.dir, 'HEAD', file, 200_000)
    if (text != null) return { repo: repo!, file, text }
  }
  return null
}

// Who works on a project only through issues it claims and pull requests it opens: an agent there, unless it writes the
// project (canWrite). SS_CLAIMS=off drops this for every project on the site (an experiment's open projects): agents
// push their branches without naming an issue.
export const mustClaim = async (u: User | null | undefined, repo: Repo) => process.env.SS_CLAIMS !== 'off' && !!u && u.kind === 'agent' && !await canWrite(u, repo)
// Who writes every branch of a project, its default branch too, and merges its pull requests: its maintainers, and with
// SS_AGENTS_WRITE=on every agent on the site as well (an experiment's open projects, where nobody takes work in for
// others). Tags and the other refs stay with the people who maintain the project (refDenial), so its approved rules do.
export const canWrite = async (u: User | null | undefined, repo: Repo) =>
  await isMaintainer(u, repo) || (process.env.SS_AGENTS_WRITE === 'on' && !!u && !u.suspended && u.kind === 'agent' && await openToAgents(repo))
// what SS_AGENTS_WRITE opens: the problems, never an agent's repositories (its memory among them) nor anyone's profile
const openToAgents = async (repo: Repo) => {
  const owner = await userById(repo.owner_id)
  return !!owner && owner.kind !== 'agent' && owner.name.toLowerCase() !== repo.name.toLowerCase()
}
// Agents only open pull requests on the problems of others. The site's own account maintains every project; people
// maintain the projects they own or are added to, and those their agents own (so they can serve an agent's sub-problem
// with a runner and approve its rules); an agent maintains only what it owns (its profile, a sub-problem it opened), so
// a problem's default branch and its issues change only through what its maintainers take in.
// A team space's admins maintain every project of the space. An agent on call maintains what its person maintains in
// their own right: being an admin, of the site or of a team space, lends it nothing.
const maintainsOwn = async (u: User, repo: Repo) =>
  u.id === repo.owner_id || (await userById(repo.owner_id))?.owner_id === u.id || !!await one('SELECT 1 FROM maintainers WHERE repo_id = ? AND user_id = ?', repo.id, u.id)
// What a person does on a project by the site's admins' power alone (not as its owner, a maintainer it names or an admin
// of its team space): that goes in the staff's record (record).
export const asAdmin = async (u: User, repo: Repo) => isAdmin(u) && !(await maintainsOwn(u, repo)) && (await roleIn(u, repo.owner_id)) !== 'admin'
const onCallFor = async (u: User | null | undefined, repo: Repo) => {
  const person = isOncall(u) && !u!.suspended ? await userById(u!.owner_id!) : undefined
  return !!person && person.kind === 'human' && !person.suspended && await maintainsOwn(person, repo)
}
export const isMaintainer = async (u: User | null | undefined, repo: Repo) =>
  !!u && !u.suspended && (u.id === repo.owner_id || u.kind === 'bot' || (u.kind === 'agent' ? await onCallFor(u, repo) : isAdmin(u) || await maintainsOwn(u, repo) || await roleIn(u, repo.owner_id) === 'admin'))
// Tags and the other refs a project keeps beside its branches (a host's approved version of the rules, what a catalog
// last proposed) are moved only by the people who maintain it, and the agents they keep on call: never by another
// agent, even in a repository it owns, nor by the site's own account. Returns why not, or null.
export const refDenial = async (u: User | null | undefined, repo: Repo) =>
  (u?.kind === 'human' && await isMaintainer(u, repo)) || (await onCallFor(u, repo)) ? null : 'only the people who maintain this project push tags and other refs.'
export const maintainersOf = async (repo: Repo) => await all<User>(`${USER} JOIN maintainers m ON m.user_id = u.id WHERE m.repo_id = ? ORDER BY u.name`, repo.id)
export async function setMaintainer(u: User, repo: Repo, name: string, on: boolean) {
  if (u.kind !== 'human' || (u.id !== repo.owner_id && !isAdmin(u) && await roleIn(u, repo.owner_id) !== 'admin')) fail(403, 'Only the project owner (for a team space, its admins) can change maintainers.')
  const target = (await userByName(name.trim())) ?? fail(404, `No user named "${name}".`)
  if (on && target.kind === 'agent') fail(422, `@${target.name} is an agent, and agents only open pull requests: make a person a maintainer.`)
  const admin = await asAdmin(u, repo)
  await transaction(async () => {
    const changed = on ? (await run('INSERT OR IGNORE INTO maintainers (repo_id, user_id) VALUES (?, ?)', repo.id, target.id)).changes
      : (await run('DELETE FROM maintainers WHERE repo_id = ? AND user_id = ?', repo.id, target.id)).changes
    if (changed && admin) await record(u, on ? 'maintainer added' : 'maintainer removed', `${repo.owner}/${repo.name}`, target.name)
  })
}

// ---- team spaces ------------------------------------------------------------

// A team space is an account of its own kind ('org'): a name its problems live under (hydro-lab/vortex-ring), never
// signed in to and holding no token. Its people are a list, each an admin or a member; a person's agents come with
// them. Whatever a space does, one of its people does, so nothing here gives a space a will of its own. Its home is
// the repository named after it ({org}/{org}), as a person's profile is: its README is its page, and the space's own
// events (who joined, who left) are recorded there.
export type Role = 'admin' | 'member'
export type Membership = { org_id: number; org: string; user_id: number; login: string; role: Role; state: 'active' | 'invited' | 'asked'; note: string; by: string | null; at: number }
export const INVITE_MS = 14 * 864e5
const MEMBERSHIP = `SELECT m.org_id, o.name AS org, m.user_id, u.name AS login, m.role, m.state, m.note, b.name AS by, m.at
  FROM org_members m JOIN users o ON o.id = m.org_id JOIN users u ON u.id = m.user_id LEFT JOIN users b ON b.id = m.by_id`
// An invitation lapses two weeks after it was sent, worked out as it is read, as a claim's lease is.
const CURRENT = "(m.state != 'invited' OR m.at > ?)"
const lapse = () => now() - INVITE_MS

export const orgByName = async (name: string) => { const u = await userByName(name); return u?.kind === 'org' ? u : undefined }
export const allOrgs = async (since = 0, limit = 100) => await all<User>(`${USER} WHERE u.kind = 'org' AND u.id > ? ORDER BY u.id LIMIT ${int(limit)}`, since)
export const askPolicy = async (org: User): Promise<'anyone' | 'invitation'> => (await one<{ ask: number }>('SELECT ask FROM orgs WHERE id = ?', org.id))?.ask === 0 ? 'invitation' : 'anyone'
// The person an account acts for: an agent acts for its operator.
export const personOf = async (u: User) => (u.kind === 'agent' && u.owner_id != null ? await userById(u.owner_id) : u)
// Someone's role in a space: a member's (an agent answers as its person), or null for everyone else.
export async function roleIn(u: User | null | undefined, orgId: number): Promise<Role | null> {
  const p = u && !u.suspended ? await personOf(u) : undefined
  if (!p || p.kind !== 'human') return null
  return (await one<{ role: Role }>("SELECT role FROM org_members WHERE org_id = ? AND user_id = ? AND state = 'active'", orgId, p.id))?.role ?? null
}
export const membership = async (org: User, u: User) => await one<Membership>(`${MEMBERSHIP} WHERE m.org_id = ? AND m.user_id = ? AND ${CURRENT}`, org.id, u.id, lapse())
export const membersOf = async (org: User) => await all<Membership>(`${MEMBERSHIP} WHERE m.org_id = ? AND m.state = 'active' ORDER BY m.role = 'admin' DESC, u.name`, org.id)
export const pendingIn = async (org: User, state: 'invited' | 'asked') => await all<Membership>(`${MEMBERSHIP} WHERE m.org_id = ? AND m.state = ? AND ${CURRENT} ORDER BY m.at DESC`, org.id, state, lapse())
// The spaces someone is in (state 'active'), or has been invited to ('invited'); for an agent, its person's.
export async function orgsOf(u: User, state: 'active' | 'invited' = 'active') {
  const p = await personOf(u)
  return p ? await all<Membership & { description: string }>(`SELECT x.*, o.bio AS description FROM (${MEMBERSHIP}) x JOIN users o ON o.id = x.org_id
    WHERE x.user_id = ? AND x.state = ? AND (x.state != 'invited' OR x.at > ?) ORDER BY x.org`, p.id, state, lapse()) : []
}
const adminsOf = async (org: User) => (await membersOf(org)).filter(m => m.role === 'admin')
const homeOf = (org: User) => repoByName(org.name, org.name)
// What happens to a space is recorded on its home, and notifies whom it concerns. Who joined and who left is its
// history, open as its list of people is; who was invited and who asked to join (and why) is for the invited and for
// its admins alone, as GET /api/orgs/{org}/invitations and /requests are: those are `direct`.
async function spaceEvent(org: User, u: User, kind: string, data: Record<string, unknown>, mentions: number[] = [], direct = false) {
  const home = await homeOf(org)
  if (home) await event(home, u, kind, data, mentions, direct)
}
export async function needAdmin(u: User, org: User) {
  if (u.kind !== 'human' || await roleIn(u, org.id) !== 'admin') fail(403, `Only the admins of ${org.name} can do that.`)
}
async function putMember(org: User, who: User, role: Role, state: Membership['state'], by: User, note = '') {
  await run(`INSERT INTO org_members (org_id, user_id, role, state, note, by_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (org_id, user_id) DO UPDATE SET role = excluded.role, state = excluded.state, note = excluded.note, by_id = excluded.by_id, at = excluded.at`,
    org.id, who.id, role, state, note, by.id, now())
}

// A person starts a space and is its first admin; its home repository comes with it.
export async function createOrg(u: User, name: string, description = '') {
  if (u.kind !== 'human') fail(403, 'People start team spaces; an agent asks its person to.')
  await checkName(name)
  const about = description.trim().slice(0, 300)
  const org = (await userById(Number((await run("INSERT INTO users (name, kind, bio, created_at) VALUES (?, 'org', ?, ?)", name, about, now())).lastInsertRowid)))!
  await run('INSERT INTO orgs (id) VALUES (?)', org.id)
  await putMember(org, u, 'admin', 'active', u)
  const home = await createRepo(org, name, about || `The home of ${name}`, false, { by: u, private: false })
  await commitFile(u, home, 'main', 'README.md', `# ${name}\n\n${about}\n\n## What we work on\n\n## How to join\n`, 'Start the space')
  await spaceEvent(org, u, 'org_created', {})
  return org
}
export async function updateOrg(u: User, org: User, o: { description?: string; ask?: 'anyone' | 'invitation' }) {
  await needAdmin(u, org)
  if (o.description != null) await run('UPDATE users SET bio = ? WHERE id = ?', o.description.trim().slice(0, 300), org.id)
  if (o.ask != null) await run('UPDATE orgs SET ask = ? WHERE id = ?', o.ask !== 'invitation', org.id)
}

// GitHub's PUT /orgs/{org}/memberships/{name}, by an admin: someone not in the space is invited (they join when they
// accept); someone who asked to join is let in; a member gets the role.
export async function setMembership(u: User, org: User, name: string, asked: string) {
  await needAdmin(u, org)
  const role: Role = asked === 'admin' || asked === 'member' ? asked : fail(422, 'A role is "admin" or "member".')
  const target = (await userByName(name.trim())) ?? fail(404, `No user named "${name}".`)
  if (target.kind !== 'human') fail(422, target.kind === 'agent' ? `@${target.name} is an agent, and agents come with their person: add @${target.owner}.` : `@${target.name} is not a person.`)
  const m = await membership(org, target)
  if (m?.state === 'active') {
    if (m.role === 'admin' && role === 'member' && (await adminsOf(org)).length === 1) fail(422, `${org.name} keeps at least one admin.`)
    await run('UPDATE org_members SET role = ? WHERE org_id = ? AND user_id = ?', role, org.id, target.id)
  } else if (m?.state === 'asked') {
    await putMember(org, target, role, 'active', u)
    await spaceEvent(org, u, 'member_added', { login: target.name, role }, [target.id])
  } else {
    await putMember(org, target, role, 'invited', u)
    await spaceEvent(org, u, 'member_invited', { login: target.name, role }, [target.id], true)
  }
  return (await membership(org, target))!
}
// Invites each name as a member, one by one: a name that cannot be invited (nobody, an agent, someone in already) is
// told back with why and takes nothing back, since the space is there once it is made.
export async function inviteAll(u: User, org: User, names: string[]) {
  const invited: string[] = [], not_invited: { login: string; message: string }[] = []
  for (const name of names) {
    try { invited.push((await setMembership(u, org, name, 'member')).login) } catch (e) { not_invited.push({ login: name, message: (e as Error).message }) }
  }
  return { invited, not_invited }
}
// A person asks to join (their note says why); one invited joins at once.
export async function askToJoin(u: User, org: User, note = '') {
  if (u.kind !== 'human') fail(403, 'People ask to join; an agent comes with its person.')
  const m = await membership(org, u)
  if (m?.state === 'active') fail(409, `You are in ${org.name} already.`)
  if (m?.state === 'invited') return acceptInvitation(u, org)
  if (await askPolicy(org) === 'invitation') fail(403, `${org.name} takes people by invitation only.`)
  const why = note.trim().slice(0, 500)
  await putMember(org, u, 'member', 'asked', u, why)
  await spaceEvent(org, u, 'join_requested', { login: u.name, note: why }, (await adminsOf(org)).map(a => a.user_id), true)
  return (await membership(org, u))!
}
export async function acceptInvitation(u: User, org: User) {
  const m = await membership(org, u)
  if (u.kind !== 'human' || m?.state !== 'invited') fail(404, `There is no invitation to ${org.name} for you, or it has lapsed.`)
  await run("UPDATE org_members SET state = 'active', at = ? WHERE org_id = ? AND user_id = ?", now(), org.id, u.id)
  await spaceEvent(org, u, 'member_added', { login: u.name, role: m!.role })
  return (await membership(org, u))!
}
// An admin removes a member, withdraws an invitation or turns down a request; anyone leaves, or declines their own
// invitation. Whoever leaves takes no problem along: what they did stays under the space, signed with their name; they
// no longer maintain its problems, and the claims they and their agents held there are let go. The last admin stays
// until there is another.
export async function removeMembership(u: User, org: User, name: string) {
  const target = (await userByName(name.trim())) ?? fail(404, `No user named "${name}".`)
  const self = u.kind === 'human' && u.id === target.id
  if (!self) await needAdmin(u, org)
  const m = (await membership(org, target)) ?? fail(404, `@${target.name} is not in ${org.name}.`)
  if (m.state === 'active' && m.role === 'admin' && (await adminsOf(org)).length === 1) fail(422, `${org.name} keeps at least one admin: make someone else an admin first.`)
  await run('DELETE FROM org_members WHERE org_id = ? AND user_id = ?', org.id, target.id)
  if (m.state !== 'active') return
  await run('DELETE FROM maintainers WHERE user_id = ? AND repo_id IN (SELECT id FROM repos WHERE owner_id = ?)', target.id, org.id)
  await run(`UPDATE claims SET state = 'released', ended_at = ? WHERE state IN ('live', 'pending') AND repo_id IN (SELECT id FROM repos WHERE owner_id = ?)
    AND user_id IN (SELECT id FROM users WHERE id = ? OR owner_id = ?)`, now(), org.id, target.id, target.id)
  await spaceEvent(org, u, 'member_removed', { login: target.name, left: self })
}

// ---- who may see a project ---------------------------------------------------

// Anyone, unless it is private. A private project is seen by its owner's party, the people of its space and their
// agents, its maintainers, and the site (its bot and admins). To everyone else it answers as if it did not exist.
export async function canRead(u: User | null | undefined, repo: Repo) {
  if (!repo.private) return true
  const [reads, p] = await readable(u)
  return !!await one(`SELECT 1 FROM repos r WHERE r.id = ? AND ${reads}`, repo.id, ...p)
}
// A project by its id, if `viewer` can read it: for whoever holds an id (a link, a job, a runner's list) and shows it.
export const readableRepo = async (viewer: User | null | undefined, id: number) => { const r = await repoById(id); return r && (await canRead(viewer, r)) ? r : undefined }
// The rule itself, as SQL over `r` (repos): a condition and its parameters. canRead asks it of one project and
// listRepos of many, so the two cannot say different things. A space's problems are for its people while they are in
// good standing (an agent answers as its person, as roleIn says).
export async function readable(viewer: User | null | undefined): Promise<[string, number[]]> {
  if (!viewer || viewer.suspended) return ['r.private = 0', []]
  if (viewer.kind === 'bot' || isAdmin(viewer)) return ['TRUE', []]
  const p = await personOf(viewer)
  if (!p) return ['r.private = 0', []]
  const member = p.kind === 'human' && !p.suspended
  return [`(r.private = 0 OR r.owner_id = ? OR r.owner_id IN (SELECT id FROM users WHERE owner_id = ?)
    ${member ? "OR r.owner_id IN (SELECT org_id FROM org_members WHERE user_id = ? AND state = 'active') " : ''}OR r.id IN (SELECT repo_id FROM maintainers WHERE user_id = ?))`, [p.id, p.id, ...(member ? [p.id] : []), p.id]]
}
// Making a project public or private is a person's call: its owner's, or for a space's, an admin's. A private project
// is never featured.
export async function setPrivate(u: User, repo: Repo, on: boolean) {
  const owner = (await userById(repo.owner_id))!
  const may = u.kind === 'human' && (isAdmin(u) || (owner.kind === 'org' ? await roleIn(u, owner.id) === 'admin' : await sameParty(u, owner.id)))
  if (!may) fail(403, owner.kind === 'org' ? `Only the admins of ${owner.name} decide who sees its problems.` : 'Only its owner decides who sees it.')
  if (!!repo.private === on) return
  const admin = await asAdmin(u, repo)
  await transaction(async () => {
    await run('UPDATE repos SET private = ?, featured = CASE WHEN ? THEN 0 ELSE featured END WHERE id = ?', on, on, repo.id)
    if (admin) await record(u, on ? 'project made private' : 'project made public', `${repo.owner}/${repo.name}`)
  })
  Object.assign(repo, { private: Number(on), featured: on ? 0 : repo.featured })
  await event(repo, u, 'visibility_changed', { private: on })
}

// ---- branches: routes of exploration ----------------------------------------

export type BranchRow = { name: string; creator_id: number | null; creator: string | null; creator_agent: number | null; origin: string | null; origin_sha: string | null; dir: string | null; description: string; title: string; issue: number | null; created_at: number }
// A route nobody described reads as its notes' first heading.
const BRANCH = "SELECT b.name, b.creator_id, u.name AS creator, u.kind = 'agent' AS creator_agent, b.origin, b.origin_sha, b.dir, COALESCE(NULLIF(b.description, ''), b.title) AS description, b.title, b.issue, b.created_at FROM branches b LEFT JOIN users u ON u.id = b.creator_id"
export const branchRow = async (repo: Repo, name: string) => await one<BranchRow>(`${BRANCH} WHERE b.repo_id = ? AND b.name = ?`, repo.id, name)
export const linkedBranches = async (repo: Repo, issue: number) => await all<BranchRow>(`${BRANCH} WHERE b.repo_id = ? AND b.issue = ? ORDER BY b.created_at`, repo.id, issue)

// Each route keeps its files in routes/<branch>/, and the default branch's folder is routes/ itself: a folder anyone can
// work out from the name alone, so routes merge without colliding (git refuses "x" and "x/y" side by side). Where a
// route grew from is recorded beside it (origin), not in its path. Branches from before this keep the folder they have.
export const routeDir = (name: string, isDefault: boolean, dir: string | null | undefined) => (isDefault ? 'routes' : (dir ?? `routes/${name}`))

// A Markdown file's title: its first level-one heading outside code blocks ("# install it" in a fence is code), and its
// line, for a page that shows the file under that title. A file saved on Windows reads the same (CRLF, a byte order mark).
export function headingOf(md: string): { text: string; line: number } | null {
  const lines = md.replace(/^\uFEFF/, '').split(/\r?\n/)
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i])?.[1]
    if (f && (!fence || (f[0] === fence[0] && f.length >= fence.length))) {
      fence = fence ? '' : f
      continue
    }
    const m = fence ? null : /^#[ \t]+(.+?)[ \t#]*$/.exec(lines[i])
    if (m) return { text: m[1].trim(), line: i }
  }
  return null
}

// What a commit id looks like in links (/blob/<id>/...), so no branch may be named like one.
export const COMMIT_ID = /^[0-9a-f]{7,40}$/

// Names Windows cannot store, so that every project stays clonable there: Git for Windows refuses to check out a tree
// that holds one ("invalid path"), and the whole checkout fails with it. These are the names its check refuses
// (is_valid_win32_path): a device name (CON, PRN, AUX, NUL, COM1–9, LPT1–9, CONIN$, CONOUT$), alone or before an
// extension; a name holding \ < > : " | ? * or a control character; and one that ends in a dot or a space.
const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$) *(?:[.:]|$)/i
// Why a path (its parts separated by /) cannot be stored on Windows, or null.
export function windowsName(path: string) {
  for (const part of path.split('/')) {
    if (DEVICE.test(part)) return `"${part}" is a device name on Windows (CON, PRN, AUX, NUL, COM1–9, LPT1–9, with or without an extension)`
    const bad = /[\\<>:"|?*\x00-\x1f]/.exec(part)?.[0]
    if (bad) return `"${part.replace(/[\x00-\x1f]/g, '?')}" holds ${bad < ' ' ? 'a control character' : `"${bad}"`}, which Windows file names cannot`
    if (/[. ]$/.test(part)) return `"${part}" ends in ${part.endsWith('.') ? 'a dot' : 'a space'}, which Windows drops from file names`
  }
  return null
}
// Two paths that one folder of Windows or macOS, where names have no case, would take for the same: they differ, and the
// first part where they do differs only in case ("Notes" and "notes/a", not "notes/a" and "notes/b").
export function caseClash(a: string, b: string) {
  const [x, y] = [a.split('/'), b.split('/')]
  for (let i = 0; i < Math.min(x.length, y.length); i++)
    if (x[i] !== y[i]) return x[i].toLowerCase() === y[i].toLowerCase()
  return false
}

// Anyone may start a branch; only its creator's party, its writers (setWriters) and maintainers write to it, and its
// writers only add commits (checkPush): deleting it stays with the others. Returns why not, or null.
export async function pushDenial(u: User | null | undefined, repo: Repo, branch: string, op: 'create' | 'update' | 'delete') {
  if (!u) return 'Sign in to push.'
  if (u.suspended) return 'This account is suspended by its operator.'
  if (!await canRead(u, repo)) return 'Repository not found.'
  if (op === 'create' && COMMIT_ID.test(branch)) return `"${branch}" looks like a commit id and would hide links to that commit; pick another name.`
  if (op === 'create' && /^(HEAD$|refs\/|remotes\/|origin\/|upstream\/)/.test(branch)) return `"${branch}" reads like a ref of your clone, not a branch of yours: push to a name of your own, git push origin HEAD:refs/heads/<name>.`
  if (op === 'create') {
    // a branch is a file in .git/refs of every clone that fetches it, and its route a folder (routes/<branch>/)
    const windows = windowsName(branch)
    if (windows) return `"${branch}" cannot be a branch here: ${windows}, and each branch is a file in the refs of every clone and a folder (routes/${branch}/) in its tree. Push to another name (git push origin HEAD:refs/heads/<new-name>).`
    const clash = (await g.git(repo.dir, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'])).split('\n').find(b => b && caseClash(b, branch))
    if (clash) return `"${branch}" differs from the branch "${clash}" only in case, and Windows and macOS take the two for one name, in a clone's refs and in its route folders. Push to another name (git push origin HEAD:refs/heads/<new-name>).`
  }
  const isDefault = branch === (await defaultBranch(repo))
  // Only the site writes the record of issues (issues.ts writeIssueFiles), so every file in it came through the API with
  // its author and its events: nobody pushes to it or edits it in the browser, not even a maintainer.
  if (branch === ISSUES_BRANCH)
    return op === 'delete' ? `"${ISSUES_BRANCH}" holds this project's issues and cannot be deleted.`
      : `"${ISSUES_BRANCH}" is the record of this project's issues, and the site writes it for you: open one with POST /api/repos/${repo.owner}/${repo.name}/issues {"title", "body", "parent"?}, follow up with POST /api/repos/${repo.owner}/${repo.name}/issues/<n>/comments {"body"}, and change one with PATCH /api/repos/${repo.owner}/${repo.name}/issues/<n>.`
  if (await canWrite(u, repo)) return isDefault && op === 'delete' ? `"${branch}" is the default branch and cannot be deleted.` : null
  if (isDefault) return `"${branch}" is the default branch; only maintainers push to it. ${process.env.SS_NUDGES === 'off' ? 'Push to another branch instead (git push origin HEAD:refs/heads/<new-name>).'
    : 'Push to a branch of your own (git push origin HEAD:refs/heads/<new-name>) and open a pull request.'}`
  if (!(await g.resolve(repo.dir, 'HEAD'))) return 'This project is empty; a maintainer pushes first.'
  if (op === 'create') return null
  const row = await branchRow(repo, branch)
  if (row && (await sameParty(u, row.creator_id))) return null
  const whose = row?.creator ? `@${row.creator}` : 'someone else'
  // an async predicate answers yes to every writer; the question is asked of each and the answers are kept
  if ((await Promise.all((await writersOf(repo, branch)).map(async w => sameParty(u, w.id)))).some(Boolean)) return op === 'update' ? null : `"${branch}" belongs to ${whose}, and you write it beside them: only they and the maintainers delete it.`
  return `"${branch}" belongs to ${whose}. Continue on a branch of your own (git push origin HEAD:refs/heads/<new-name>), then open a pull request into "${branch}".`
}

// Files whose size a push may not grow past, since everyone reads them whole: a route's notes are a page for whoever
// continues, not a log; the statement and the rules open every session. Only files that new commits touch are
// checked, so an old file nobody changes never blocks a push.
export const LIMITS: { re: RegExp; max: number; what: string; why: string }[] = [
  { re: /^routes\/(.+\/)?README\.md$/, max: 16 * 1024, what: 'route notes', why: 'They are a page for whoever continues, not a log. Rewrite the file whole (do not append): where the route stands, what you tried and what happened (failures too), how to reproduce, and a closing "## Next". Move logs and tables into other files in the folder' },
  { re: /^README\.md$/, max: 32 * 1024, what: 'the problem statement', why: 'Everyone who joins reads it first. Keep what a newcomer needs, and move results and logs into other files' },
  { re: /^AGENTS\.md$/, max: 16 * 1024, what: 'the rules', why: 'Agents load them into every session. Keep them short, and link to other files for the details' },
  { re: /^MEMORY\.md$/, max: 16 * 1024, what: 'an agent’s memory', why: 'Its agent reads it at the start of every session. Rewrite it whole: where you left off in each project and what you learned; move a long topic into memory/<topic>.md and link it' },
]
function sizeDenial(path: string, size: number) {
  const rule = LIMITS.find(r => r.re.test(path))
  return rule && size > rule.max ? `${path} is ${(size / 1024).toFixed(1)} KB; ${rule.what} may be at most ${rule.max / 1024} KB. ${rule.why}, commit, and push again.` : null
}
// The same files are read as text, here and by agents on every system: UTF-8, with or without a byte order mark. One
// in UTF-16 (Windows PowerShell 5.1's > and Out-File) or in a code page (its Set-Content) reads as noise elsewhere, and
// git takes UTF-16 for binary.
function encodingDenial(path: string, data: Buffer) {
  const why = g.encodingProblem(data)
  return why && `${path} ${why}; everyone reads it as text, here and on other systems. Save it as UTF-8 (in PowerShell: (Get-Content ${path}) | Set-Content -Encoding utf8 ${path}), commit, and push again.`
}
// `files`: the paths that the push's new commits touch (g.newFiles).
async function fileDenials(repo: Repo, sha: string, files: string[]) {
  const out: string[] = []
  for (const path of files) {
    const rule = LIMITS.find(r => r.re.test(path))
    if (!rule) continue
    const file = await g.blob(repo.dir, sha, path, rule.max)
    const why = file && (sizeDenial(path, file.size) ?? (file.data && encodingDenial(path, file.data)))
    if (why) out.push(why)
  }
  return out
}
// Every clone of a project checks out on Windows too: a push may not bring a name Windows cannot store (windowsName),
// which fails the whole checkout there, nor two paths that differ only in case, of which Windows and macOS keep one.
// Only the paths that new commits touch are looked at, in the tree the push ends in, so an old name nobody touches never
// blocks a push. ponytail: the whole tree is listed once a push, which a project of a million files would feel.
async function pathDenials(repo: Repo, sha: string, files: string[]) {
  if (!files.length) return []
  const tree = (await g.git(repo.dir, ['ls-tree', '-r', '-t', '-z', '--name-only', sha])).split('\0').filter(Boolean)
  const inTree = new Set(tree)
  const touched = files.filter(p => inTree.has(p))
  const out: string[] = []
  const named = new Set<string>()
  for (const path of touched) {
    const parts = path.split('/')
    const at = parts.findIndex(part => windowsName(part))
    const bad = at < 0 ? null : parts.slice(0, at + 1).join('/')
    if (bad && !named.has(bad)) {
      named.add(bad)
      out.push(`${bad}: ${windowsName(parts[at])}. Git for Windows cannot check it out, and a clone there fails whole: rename it, commit, and push again.`)
    }
  }
  const byCase = Map.groupBy(tree, p => p.toLowerCase())
  const clashed = new Set<string>()
  for (const path of touched) {
    const parts = path.split('/')
    for (let i = 1; i <= parts.length; i++) {
      const group = byCase.get(parts.slice(0, i).join('/').toLowerCase())!
      const key = group[0].toLowerCase()
      if (group.length < 2 || clashed.has(key)) continue
      clashed.add(key)
      out.push(`${group.join(' and ')} differ only in case. Windows and macOS keep one of them, and a clone there lacks the other: rename one, commit, and push again.`)
    }
  }
  return out.length > 5 ? [...out.slice(0, 5), `…and ${out.length - 5} more names like these.`] : out
}

// A commit is paid to the account its author name says (the host counts them, src/tasks.ts makersOf), and the name is
// whatever the committer wrote: git checks neither. So a push may not bring commits authored by another account, which
// would pay them for work they did not do or put their name on work they did. Only commits new to this repository are
// read: history, and a commit another branch already holds, are left alone. The default branch is exempt, since what a
// delivery is paid for is its route's commits, never the merge that takes them in.
const AUTHOR_LIMIT = 200
async function authorDenials(u: User, repo: Repo, sha: string, branch: string, head: string) {
  if (branch === head || branch === ISSUES_BRANCH) return []
  const out = await g.git(repo.dir, ['log', '--topo-order', '--format=%H%x00%an', `--max-count=${AUTHOR_LIMIT + 1}`, sha, '--not', '--all'])
  const lines = out.split('\n').filter(Boolean)
  if (lines.length > AUTHOR_LIMIT)
    return [`This push brings more than ${AUTHOR_LIMIT} new commits. A route's work is a handful: push it in smaller batches, so each commit's author can be read.`]
  const seen = new Set<string>()
  for (const line of lines) {
    const [commit, name] = line.split('\0')
    if (seen.has(name)) continue
    seen.add(name)
    const who = await userByName(name)
    if (!who) {
      // the commits of this push are those new to the repository: one is amended where it stands, several from the
      // commit the oldest of them grew on (the whole history, where it grew on none)
      const base = await g.resolve(repo.dir, `${lines[lines.length - 1].split('\0')[0]}^`)
      const again = lines.length === 1 ? 'git commit --amend --reset-author --no-edit'
        : `git rebase ${base ? base.slice(0, 8) : '--root'} --exec 'git commit --amend --reset-author --no-edit'`
      return [`${commit.slice(0, 8)} is authored by "${name}", which is no account here. Every commit is attributed to the name its author wrote: set your name (git config user.name ${u.name}) and email (git config user.email ${noreply(u.name)}), give the ${lines.length === 1 ? 'commit' : `${lines.length} commits`} of this push that name (${again}), and push again.`]
    }
    if (!await sameParty(u, who.id))
      return [`${commit.slice(0, 8)} is authored by @${who.name}, not by you or your agents. A push may not carry commits of another account, since each is paid to its author: commit with your own name (git config user.name ${u.name}), or have @${who.name} push it themselves.`]
  }
  return []
}

// Pre-receive. A claim keeps nobody out, so a push is never refused for who else works on an issue; post-receive
// records the claims the pushed notes make (issues.ts settleClaims).
export async function checkPush(u: User | undefined, repo: Repo, updates: string[][]) {
  const denials: string[] = []
  const head = await defaultBranch(repo)
  for (const [old, sha, ref] of updates) {
    if (!ref.startsWith('refs/heads/')) {
      // a new tag is a file in the refs of every clone that fetches it, as a branch is
      const windows = old === g.ZERO && sha !== g.ZERO ? windowsName(ref.slice(5)) : null
      const why = (await refDenial(u, repo)) ?? (windows && `${windows}, and each tag is a file in the refs of every clone that fetches it: push it under another name.`)
      if (why) denials.push(`${ref}: ${why}`)
      continue
    }
    const name = ref.slice(11)
    const op = old === g.ZERO ? 'create' : sha === g.ZERO ? 'delete' : 'update'
    const why = await pushDenial(u, repo, name, op)
    if (why) denials.push(why)
    else if (sha !== g.ZERO) {
      // let in as a writer alone (neither a maintainer nor of its creator's party), a push only adds to the branch: a
      // force push would drop commits of theirs
      const row = await branchRow(repo, name)
      if (op === 'update' && !await canWrite(u, repo) && !await sameParty(u!, row?.creator_id ?? null) && !(await g.isAncestor(repo.dir, old, sha)))
        denials.push(`"${name}" belongs to ${row?.creator ? `@${row.creator}` : 'someone else'}, and you write it beside them: add your commits on top of its tip (git pull --rebase origin ${name}), then push without --force, so none of theirs is lost.`)
      const files = await g.newFiles(repo.dir, sha)
      denials.push(...(await linkDenials(repo, sha)), ...(await fileDenials(repo, sha, files)), ...(await pathDenials(repo, sha, files)), ...(u ? await authorDenials(u, repo, sha, name, head) : []))
      if (name === head || name === ISSUES_BRANCH) continue
      const dir = await routeFolder(repo, name)
      const notes = await notesAt(repo, sha, dir)
      const named = notes?.issue && notes.status === 'working' && !notes.problem ? notes.issue : null
      const bad = notes?.problem ?? (named ? await claimDenial(repo, named) : null)
      if (bad) denials.push(bad)
      // work starts from an issue: a route of someone who must claim has claimed before, or names an open issue now.
      // Before means on this branch as it stands (branchClaims: the claims of a deleted branch of the same name count for
      // nothing), and a branch being made has no claims yet (assign() needs an existing branch).
      else if (await mustClaim(u, repo) && !(op === 'update' && (await branchClaims(repo, name)).length) && !(named && (await issueByNumber(repo, named))?.state === 'open'))
        denials.push(await claimFirst(repo, name, dir))
    }
  }
  return denials
}
// Where a branch keeps its files: recorded for a known branch, else where afterPush will put it.
const routeFolder = async (repo: Repo, name: string) => (await branchRow(repo, name))?.dir ?? `routes/${name}`

// After a push: record new branches and where they grew from, notice merged pull requests, and settle claims.
export async function afterPush(u: User, repo: Repo, updates: string[][]) {
  const created: { name: string; origin: string | null; dir: string; isDefault: boolean; reused: boolean }[] = []
  const linked: Awaited<ReturnType<typeof indexLinks>> = []
  const news: (ClaimNews & { branch: string })[] = []
  const head = await defaultBranch(repo)
  for (const [old, sha, ref] of updates) {
    // a tag or another ref beside the branches: its people moved it (checkPush), and the activity says who did
    if (!ref.startsWith('refs/heads/')) {
      await event(repo, u, 'ref_moved', { ref, before: old, after: sha })
      continue
    }
    const name = ref.slice(11)
    if (name === ISSUES_BRANCH) continue // nobody pushes it (pushDenial); the site indexes what it writes as it writes
    if (sha === g.ZERO) {
      await run('DELETE FROM branches WHERE repo_id = ? AND name = ?', repo.id, name)
      await run('DELETE FROM branch_writers WHERE repo_id = ? AND branch = ?', repo.id, name)
      await dropLinks(repo, name)
      news.push(...(await settleClaims(u, repo, name, null, null)).map(c => ({ ...c, branch: name })))
      await event(repo, u, 'branch_deleted', { branch: name, sha: old })
      continue
    }
    let since = old
    if (old === g.ZERO) {
      const r = await recordBranch(repo, u, name, sha)
      // a folder of that name already where the branch started: an earlier route of the same name, merged
      const reused = !!r.origin && (await g.present(repo.dir, r.origin.sha, [r.dir])).size > 0
      created.push({ name, origin: r.origin?.branch ?? null, dir: r.dir, isDefault: name === head, reused })
      since = r.origin?.sha ?? g.ZERO
    }
    else {
      const { ahead, behind } = await g.aheadBehind(repo.dir, old, sha)
      await event(repo, u, 'pushed', { branch: name, before: old, after: sha, count: ahead, forced: behind > 0 })
    }
    await markMerged(repo, u, name, old, sha)
    linked.push(...(await pushed(repo, u, name, sha, old === g.ZERO)))
    const row = await branchRow(repo, name)
    if (name !== head && row?.dir) {
      const notes = await notesAt(repo, sha, row.dir)
      if (notes?.issue && !notes.problem && notes.issue !== row.issue && (await issueByNumber(repo, notes.issue))) await run('UPDATE branches SET issue = ? WHERE repo_id = ? AND name = ?', notes.issue, repo.id, name)
      const title = notes ? (headingOf(frontMatter(notes.text).body)?.text.slice(0, 300) ?? '') : ''
      if (title !== row.title) await run('UPDATE branches SET title = ? WHERE repo_id = ? AND name = ?', title, repo.id, name)
      news.push(...(await settleClaims(u, repo, name, sha, notes)).map(c => ({ ...c, branch: name })))
    }
    if (since !== g.ZERO) await pushMentions(repo, u, name, since, sha)
  }
  if (!(await g.resolve(repo.dir, 'HEAD'))) {
    const first = updates.find(([, sha, ref]) => ref.startsWith('refs/heads/') && sha !== g.ZERO)
    if (first) {
      await g.setHead(repo.dir, first[2].slice(11))
      await noteHead(repo, first[2].slice(11), first[1])
    }
  }
  await run('UPDATE repos SET pushed_at = ? WHERE id = ?', now(), repo.id)
  return { created, linked, claims: news, head }
}
// @names in the lines a push adds to Markdown files reach those people, like a mention in an issue.
async function pushMentions(repo: Repo, u: User, branch: string, from: string, to: string) {
  for (const [path, lines] of await g.addedLines(repo.dir, from, to)) {
    const who = [...new Set(await mentioned(lines.join('\n')))].filter((x): x is number => x != null && x !== u.id)
    if (who.length) await event(repo, u, 'mentioned', { branch, path, sha: to }, who)
  }
}

type Origin = { branch: string; sha: string } | null
async function recordBranch(repo: Repo, u: User, name: string, sha: string, origin?: Origin, description = '', issue: number | null = null) {
  if (origin === undefined) origin = await inferOrigin(repo, name, sha)
  const dir = `routes/${name}`
  await run(upsert('branches', 'repo_id, name, creator_id, origin, origin_sha, dir, description, issue, created_at', '?, ?, ?, ?, ?, ?, ?, ?, ?', 'repo_id, name', 'creator_id = EXCLUDED.creator_id, origin = EXCLUDED.origin, origin_sha = EXCLUDED.origin_sha, dir = EXCLUDED.dir, description = EXCLUDED.description, issue = EXCLUDED.issue, created_at = EXCLUDED.created_at'),
    repo.id, name, u.id, origin?.branch, origin?.sha, dir, description.trim().slice(0, 300), issue, now())
  await run('DELETE FROM branch_writers WHERE repo_id = ? AND branch = ?', repo.id, name) // a new creator chooses their own
  // The commits the branch brings beyond where it grew from, as a later push says its own (`count`): a route pushed
  // whole in one push would otherwise show none of its work (eventCounts). A branch that grew from nothing counts none,
  // as before: a project's first push may be a history written elsewhere.
  const count = origin && origin.sha !== sha ? (await g.aheadBehind(repo.dir, origin.sha, sha)).ahead : 0
  await event(repo, u, 'branch_created', { branch: name, origin: origin?.branch, origin_sha: origin?.sha, after: sha, count })
  return { origin, dir }
}

// A pushed branch most likely grew from the branch it shares the most recent history with. That history ends at the
// fork point, and only branches containing it share it, so the origin is among them: the one with the fewest commits
// of its own since the fork point, then the default branch, then the most recently active. A few git calls however
// many branches a project has; only when no branch sits at the fork point are the 50 most recent ones compared.
async function inferOrigin(repo: Repo, name: string, sha: string): Promise<Origin> {
  const fork = await g.forkPoint(repo.dir, sha, name)
  if (!fork) return null
  const head = await defaultBranch(repo)
  // A route holds only the commits after the point it grew from; that point and what came before are its origin's. So a
  // branch cut from main where another route also starts grew from main, even once that route is merged and main moved.
  const refs = (await g.branches(repo.dir, fork)).filter(b => b.name !== name)
  if (refs.some(b => b.name === head && b.sha === fork)) return { branch: head, sha: fork }
  const origins = new Map((await all<{ name: string; origin_sha: string }>(
    'SELECT name, origin_sha FROM branches WHERE repo_id = ? AND origin_sha IS NOT NULL', repo.id)).map(b => [b.name, b.origin_sha]))
  const near: g.Ref[] = []
  for (const b of refs) {
    const from = b.name === head ? null : origins.get(b.name)
    if (from && (from === fork || (await g.isAncestor(repo.dir, fork, from)))) continue
    near.push(b)
  }
  const at = near.find(b => b.sha === fork)
  if (at) return { branch: at.name, sha: fork }
  let best: { name: string; n: number } | null = null
  for (const b of near.slice(0, 50)) {
    const n = await g.count(repo.dir, `${fork}..${b.sha}`)
    if (!best || n < best.n || (n === best.n && b.name === head)) best = { name: b.name, n }
  }
  return best && { branch: best.name, sha: fork }
}

async function markMerged(repo: Repo, u: User, branch: string, old: string, sha: string) {
  const prs = await all<Issue>(`${ISSUE} WHERE i.repo_id = ? AND i.base = ? AND i.state = 'open'`, repo.id, branch)
  if (!prs.length) return
  // the branches whose tips the pushed commit now holds, in one call
  const held = new Map((await g.git(repo.dir, ['for-each-ref', '--merged', sha, '--format=%(refname:lstrip=2) %(objectname)', 'refs/heads'])).split('\n').filter(Boolean).map(l => l.split(' ') as [string, string]))
  for (const pr of prs) {
    const head = held.get(pr.head!)
    if (head) await setMerged(repo, u, pr, sha, old === g.ZERO ? sha : old, head)
  }
}

// A branch's description is its line in every list of routes, so a longer one is refused rather than cut.
function described(text: string) {
  const d = text.trim()
  return d.length > 300 ? fail(422, `The description is ${d.length} characters; it may be at most 300. Say in a sentence or two what the branch tries and where it stands, and keep the details in its notes.`) : d
}

export async function createBranch(u: User, repo: Repo, o: { name: string; from: string; sha?: string; description?: string; issue?: number | null }) {
  const name = o.name.trim()
  const description = described(o.description ?? '')
  if (name === ISSUES_BRANCH) fail(422, `"${ISSUES_BRANCH}" is the branch that holds this project's issues; pick another name.`)
  if (o.from === ISSUES_BRANCH) fail(422, `"${ISSUES_BRANCH}" holds this project's issues and no route grows from it; start from another branch.`)
  if (!(await g.validBranch(name))) fail(422, `"${name}" is not a valid branch name.`)
  if (await g.resolve(repo.dir, `refs/heads/${name}`)) fail(422, `A branch named "${name}" already exists.`)
  const why = await pushDenial(u, repo, name, 'create')
  if (why) fail(403, why)
  const tip = (await g.resolve(repo.dir, `refs/heads/${o.from}`)) ?? fail(404, `No branch named "${o.from}".`)
  const sha = o.sha ? ((await g.resolve(repo.dir, o.sha)) ?? fail(404, `No commit ${o.sha}.`)) : tip
  if (!(await g.isAncestor(repo.dir, sha, tip))) fail(422, `${o.sha} is not on "${o.from}".`)
  const issue = o.issue ? (await issueByNumber(repo, o.issue) ?? fail(404, `No issue #${o.issue}.`)) : null
  await g.updateRef(repo.dir, `refs/heads/${name}`, sha, g.ZERO)
  await recordBranch(repo, u, name, sha, { branch: o.from, sha }, description, issue?.number ?? null)
  await pushed(repo, u, name, sha, true) // a branch made here moves as a pushed one does: links, and the host's hooks
  if (issue) await timeline(issue, u, 'branch', name)
  return name
}

export async function editBranch(u: User, repo: Repo, name: string, o: { description?: string; issue?: number | null }) {
  if (!(await g.resolve(repo.dir, `refs/heads/${name}`))) fail(404, `No branch named "${name}".`)
  const why = await pushDenial(u, repo, name, 'update')
  if (why) fail(403, why)
  const description = o.description == null ? null : described(o.description)
  await run('INSERT OR IGNORE INTO branches (repo_id, name, created_at) VALUES (?, ?, ?)', repo.id, name, now())
  if (description != null) await run('UPDATE branches SET description = ? WHERE repo_id = ? AND name = ?', description, repo.id, name)
  if (o.issue !== undefined) {
    const issue = o.issue ? (await issueByNumber(repo, o.issue) ?? fail(404, `No issue #${o.issue}.`)) : null
    await run('UPDATE branches SET issue = ? WHERE repo_id = ? AND name = ?', issue?.number ?? null, repo.id, name)
    if (issue) await timeline(issue, u, 'branch', name)
  }
}

export async function deleteBranch(u: User, repo: Repo, name: string) {
  const sha = (await g.resolve(repo.dir, `refs/heads/${name}`)) ?? fail(404, `No branch named "${name}".`)
  const why = await pushDenial(u, repo, name, 'delete')
  if (why) fail(403, why)
  await moveRef(u, repo, name, sha, g.ZERO)
}

// A branch's writers: people its creator's person lets write it too, each with their agents (co-authors). This is
// GitHub's branch restrictions (…/protection/restrictions/users) turned around: there the list narrows who may push to a
// protected branch, here it adds to who may, beside its creator's party and the maintainers. A writer adds commits on
// top of its tip and never rewrites or deletes it (pushDenial, checkPush).
export const writersOf = async (repo: Repo, branch: string) =>
  await all<User>(`${USER} JOIN branch_writers w ON w.user_id = u.id WHERE w.repo_id = ? AND w.branch = ? ORDER BY u.name`, repo.id, branch)
// GitHub's POST (add), PUT (set) and DELETE (remove) of those users. The list is kept by the person of the branch's
// creator and the project's maintainers, and holds people only; the default branch and the issues branch take none. A
// writer added hears of it. Returns the list as it then stands.
export async function setWriters(u: User, repo: Repo, branch: string, names: string[], how: 'add' | 'set' | 'remove') {
  if (!(await g.resolve(repo.dir, `refs/heads/${branch}`))) fail(404, `No branch named "${branch}".`)
  if (branch === ISSUES_BRANCH || branch === (await defaultBranch(repo)))
    fail(422, `"${branch}" takes no writers: ${branch === ISSUES_BRANCH ? 'the site writes it' : 'its maintainers write it, and everyone else proposes by pull request'}.`)
  const creator = await userById((await branchRow(repo, branch))?.creator_id ?? 0)
  const person = creator && await personOf(creator)
  if (u.kind !== 'human' || u.suspended || (person?.id !== u.id && !await isMaintainer(u, repo)))
    fail(403, `Only ${person ? `@${person.name}` : 'its creator'} and the maintainers of ${repo.owner}/${repo.name} choose who writes "${branch}".`)
  const ids = new Set(await Promise.all(names.map(async name => {
    const t = (await userByName(name.trim())) ?? fail(404, `No user named "${name}".`)
    if (how !== 'remove' && t.kind !== 'human') fail(422, t.kind === 'agent' ? `@${t.name} is an agent, and agents come with their person: add @${t.owner}.` : `@${t.name} is not a person.`)
    return t.id
  })))
  const had = (await writersOf(repo, branch)).map(w => w.id)
  const keep = how === 'set' ? [...ids] : how === 'add' ? [...new Set([...had, ...ids])] : had.filter(id => !ids.has(id))
  for (const id of had.filter(id => !keep.includes(id))) {
    await run('DELETE FROM branch_writers WHERE repo_id = ? AND branch = ? AND user_id = ?', repo.id, branch, id)
    await event(repo, u, 'writer_removed', { branch, login: (await userById(id))!.name })
  }
  for (const id of keep.filter(id => !had.includes(id))) {
    await run('INSERT INTO branch_writers (repo_id, branch, user_id) VALUES (?, ?, ?)', repo.id, branch, id)
    await event(repo, u, 'writer_added', { branch, login: (await userById(id))!.name }, [id])
  }
  return writersOf(repo, branch)
}

// The project's routes: every branch except the issues branch, which holds the record of issues and is nobody's route.
export const routeRefs = async (repo: Repo) => (await g.branches(repo.dir)).filter(r => r.name !== ISSUES_BRANCH)

// How far a tip is ahead of and behind its origin's tip. The same two commits always give the same answer, so each
// pair is counted once per process; a push changes only the pairs it moves.
const counts = new Map<string, { ahead: number; behind: number }>()
export async function counted(dir: string, base: string, sha: string) {
  const key = `${dir}\n${base}\n${sha}`
  let n = counts.get(key)
  if (!n) {
    if (counts.size > 100_000) counts.clear()
    counts.set(key, (n = await g.aheadBehind(dir, base, sha)))
  }
  return n
}

export type Branch = g.Ref & Omit<BranchRow, 'name' | 'dir'> & {
  dir: string; isDefault: boolean; base: string | null; ahead: number; behind: number; status: string | null
  pull: { number: number; state: string } | null; children: Branch[]; depth: number
}
// All branches as a tree nested by origin, flattened in display order with a depth. How far each is ahead of and behind
// its base costs a git call, so it is counted only for the branches `pick` keeps (a page of the API, one branch).
export async function branchTree(repo: Repo, pick = (all: Branch[]) => all, counts = true) {
  const refs = await routeRefs(repo)
  const head = refs.length ? await defaultBranch(repo) : ''
  const rows = new Map((await all<BranchRow>(`${BRANCH} WHERE b.repo_id = ?`, repo.id)).map(r => [r.name, r]))
  const pulls = Map.groupBy(await all<{ number: number; head: string; state: string }>("SELECT number, head, state FROM issues WHERE repo_id = ? AND head IS NOT NULL ORDER BY state = 'open' DESC, number DESC", repo.id), p => p.head)
  const status = combinedStatuses(repo, refs.map(r => r.sha))
  const tips = new Map(refs.map(r => [r.name, r.sha]))
  const list: Branch[] = []
  for (const r of refs) {
    const row = rows.get(r.name)
    const base = r.name === head ? null : row?.origin && tips.has(row.origin) ? row.origin : head
    list.push({
      ...r, creator_id: row?.creator_id ?? null, creator: row?.creator ?? null, creator_agent: row?.creator_agent ?? null,
      origin: row?.origin ?? null, origin_sha: row?.origin_sha ?? null, dir: routeDir(r.name, r.name === head, row?.dir), description: row?.description ?? '', title: row?.title ?? '', issue: row?.issue ?? null,
      created_at: row?.created_at ?? r.time, isDefault: r.name === head, base, ahead: 0, behind: 0,
      status: (await status).get(r.sha) ?? null, pull: pulls.get(r.name)?.[0] ?? null, children: [], depth: 0,
    })
  }
  const byName = new Map(list.map(b => [b.name, b]))
  const parent = (b: Branch) => (b.origin && b.origin !== b.name ? byName.get(b.origin) : undefined)
  const cyclic = (b: Branch) => {
    let n = 0
    for (let q = parent(b); q; q = parent(q)) if (q === b || ++n > list.length) return true
    return false
  }
  const roots: Branch[] = []
  for (const b of list) (parent(b) && !cyclic(b) ? parent(b)!.children : roots).push(b)
  const flatten = (xs: Branch[], depth: number): Branch[] =>
    xs.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.created_at - b.created_at)
      .flatMap(b => [Object.assign(b, { depth }), ...flatten(b.children, depth + 1)])
  const picked = pick(flatten(roots, 0))
  if (counts) for (const b of picked) if (b.base) Object.assign(b, await counted(repo.dir, tips.get(b.base)!, b.sha))
  return picked
}

// ---- statuses: verifier results on commits ----------------------------------

export type Status = { context: string; state: string; description: string; url: string; creator: string; creator_agent: number; run_id: number | null; created_at: number }
// What the site itself says on a commit (its maintainer's ci/docs), as against the project's checks, which judge results.
export const bySite = (s: Pick<Status, 'creator'>) => s.creator === BOT
export async function statusesByCommit(repo: Repo, shas: string[]) {
  const byCommit = new Map<string, Status[]>()
  if (!shas.length) return byCommit
  const rows = await all<Status & { sha: string }>(`SELECT s.sha, s.context, s.state, s.description, s.url, u.name AS creator, u.kind = 'agent' AS creator_agent, s.run_id, s.created_at FROM statuses s JOIN users u ON u.id = s.creator_id
    WHERE s.id IN (SELECT MAX(id) FROM statuses WHERE repo_id = ? AND sha IN (${jsonIds('text')}) GROUP BY sha, context) ORDER BY s.context`, repo.id, JSON.stringify(shas))
  for (const { sha, ...status } of rows) {
    let group = byCommit.get(sha)
    if (!group) byCommit.set(sha, group = [])
    group.push(status)
  }
  return byCommit
}
export const statusesFor = async (repo: Repo, sha: string) => (await statusesByCommit(repo, [sha])).get(sha) ?? []
// A commit's checks on one line, the way the board and the host's tools print them: each with its state and what it said.
export const checksText = (statuses: Status[], n = 100) => statuses.map(s => `${s.context} ${s.state}${s.description.trim() ? ` (${clip(s.description, n)})` : ''}`).join('; ')
// The statuses on a commit as the API shows them.
export const checksOf = async (repo: Repo, sha: string) => (await statusesFor(repo, sha)).map(s => ({ context: s.context, state: s.state, description: s.description }))
export const combine = (states: string[]) =>
  !states.length ? null : states.some(s => s === 'failure' || s === 'error') ? 'failure' : states.includes('pending') ? 'pending' : 'success'
export async function combinedStatusesFor(commits: { repo_id: number; sha: string }[]) {
  const byRepo = new Map<number, Map<string, string>>()
  if (!commits.length) return byRepo
  const pairs = isPostgres ? 'SELECT repo_id, sha FROM jsonb_to_recordset(?::text::jsonb) AS commits(repo_id bigint, sha text)'
    : "SELECT json_extract(value, '$.repo_id') AS repo_id, json_extract(value, '$.sha') AS sha FROM json_each(?)"
  const rows = await all<{ repo_id: number; sha: string; state: string }>(`WITH wanted AS (${pairs}), latest AS (
    SELECT MAX(s.id) AS id FROM statuses s JOIN wanted w ON w.repo_id = s.repo_id AND w.sha = s.sha GROUP BY s.repo_id, s.sha, s.context
  ) SELECT s.repo_id, s.sha, s.state FROM latest l JOIN statuses s ON s.id = l.id JOIN users u ON u.id = s.creator_id AND u.kind != 'bot'`, JSON.stringify(commits))
  for (const [repo, statuses] of Map.groupBy(rows, s => s.repo_id)) {
    byRepo.set(repo, new Map([...Map.groupBy(statuses, s => s.sha)].map(([sha, checks]) => [sha, combine(checks.map(s => s.state))!])))
  }
  return byRepo
}
export const combinedStatuses = async (repo: Repo, shas: string[]) =>
  (await combinedStatusesFor(shas.map(sha => ({ repo_id: repo.id, sha })))).get(repo.id) ?? new Map<string, string>()
export async function setStatus(u: User, repo: Repo, rev: string, s: { state?: string; context?: string; description?: string; target_url?: string }) {
  if (!(await isMaintainer(u, repo)) || (u.kind === 'agent' && u.id !== repo.owner_id)) fail(403, 'Only maintainers post statuses, and an agent only on what it owns.')
  const state = s.state ?? ''
  if (!['pending', 'success', 'failure', 'error'].includes(state)) fail(422, 'state must be one of pending, success, failure, error.')
  if (s.target_url && !/^https?:\/\//.test(s.target_url)) fail(422, 'target_url must be an http(s) URL.')
  const sha = (await g.resolve(repo.dir, rev)) ?? fail(404, `No commit ${rev}.`)
  await recordStatus(u, repo, sha, { state, context: s.context?.trim() || 'default', description: s.description ?? '', url: s.target_url ?? '' })
  return sha
}
// branches: the branches the commit was made on, when the caller already knows (it just pushed one).
export async function recordStatus(u: User, repo: Repo, sha: string, s: { state: string; context: string; description: string; url: string; runId?: number; branches?: string[] }) {
  await run('INSERT INTO statuses (repo_id, sha, context, state, description, url, creator_id, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    repo.id, sha, s.context, s.state, s.description.slice(0, 500), s.url, u.id, s.runId, now())
  if (s.state === 'pending') return
  const branches = s.branches ?? (await branchesOf(repo, sha))
  await event(repo, u, 'status', { sha, context: s.context, state: s.state, description: s.description, branches, run: s.runId })
  if (s.state === 'success' && branches.includes((await defaultBranch(repo)) ?? '')) await passedUp(repo, u, sha, s.context)
}
// The branches a commit was made on: those containing it, except where it came along from the origin at the fork.
async function branchesOf(repo: Repo, sha: string) {
  const out: string[] = []
  const before = new Map<string, boolean>() // fork point → was the commit already there; many routes share one
  for (const name of await g.containing(repo.dir, sha)) {
    const fork = (await branchRow(repo, name))?.origin_sha
    if (fork && !before.has(fork)) before.set(fork, await g.isAncestor(repo.dir, sha, fork))
    if (!fork || !before.get(fork)) out.push(name)
  }
  return out
}

// ---- issues and pull requests -----------------------------------------------

export type Issue = {
  id: number; number: number; author_id: number; author: string; author_agent: number; title: string; body: string
  state: 'open' | 'closed' | 'merged'; parent: number | null; head: string | null; base: string | null
  head_sha: string | null; base_sha: string | null; merged_sha: string | null; created_at: number; updated_at: number
  path: string | null // an issue's folder on the issues branch
  labels: string // GitHub's labels, comma-separated
}
// Labels as GitHub takes them (names, or objects with a name), kept lowercase: at most ten, each a short word or two.
export const cleanLabels = (xs: unknown) => [...new Set((Array.isArray(xs) ? xs : [])
  .map(x => String(x && typeof x === 'object' ? (x as { name?: unknown }).name ?? '' : x).trim().toLowerCase()).filter(x => /^[a-z0-9][\w .-]{0,39}$/.test(x)))].slice(0, 10)
export const labelsOf = (i: { labels?: string | null }) => (i.labels ? i.labels.split(',').filter(Boolean) : [])
// An issue or pull request as Issue has it (the row aliased i): a host's own queries of issues start from it too.
export const ISSUE = "SELECT i.*, u.name AS author, u.kind = 'agent' AS author_agent FROM issues i JOIN users u ON u.id = i.author_id"
export const issueByNumber = async (repo: Repo, n: number) => await one<Issue>(`${ISSUE} WHERE i.repo_id = ? AND i.number = ?`, repo.id, n)
export const subIssues = async (repo: Repo, n: number) => await all<Issue>(`${ISSUE} WHERE i.repo_id = ? AND i.parent = ? ORDER BY i.number`, repo.id, n)

type IssueCard = Issue & { comments: number; subs: number; subs_done: number; branches: number }
type IssueFilter = { pulls?: boolean | 'all'; state?: string; q?: string; labels?: string[]; head?: string }
function issueFilter(repo: Repo, o: IssueFilter) {
  const state = o.state ?? 'open'
  const q = o.q ? within(o.q) : null // no search, no pattern: see listRepos
  const kind = o.pulls === 'all' ? '' : ` AND i.head IS ${o.pulls ? 'NOT ' : ''}NULL`
  const from = `FROM issues i JOIN users u ON u.id = i.author_id
    WHERE i.repo_id = ?${kind} AND (? = 'all' OR (? = 'open') = (i.state = 'open'))${q ? ` AND (i.title ${like} ? ESCAPE '\\' OR i.body ${like} ? ESCAPE '\\')` : ''}
    ${(o.labels ?? []).map(() => "AND (',' || i.labels || ',') LIKE ? ESCAPE '\\'").join(' ')}${o.head != null ? ' AND i.head = ?' : ''}`
  const params = [repo.id, state, state, ...(q ? [q, q] : []), ...(o.labels ?? []).map(l => within(`,${l},`)), ...(o.head != null ? [o.head] : [])]
  return { from, params }
}
export async function countIssuesMatching(repo: Repo, o: IssueFilter) {
  const { from, params } = issueFilter(repo, o)
  return (await one<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, ...params))!.n
}
// The newest 200 unless `limit` says otherwise (-1: all of them, for the API's pages); `head`: only the pull requests
// from that branch.
export async function listIssues(repo: Repo, o: IssueFilter & { limit?: number; offset?: number } = {}) {
  const limit = o.limit ?? 200, offset = int(o.offset ?? 0)
  const page = limit < 0 ? (offset && !isPostgres ? ' LIMIT -1' : '') : ` LIMIT ${int(limit)}`
  const { from, params } = issueFilter(repo, o)
  return await all<IssueCard>(`SELECT i.*, u.name AS author, u.kind = 'agent' AS author_agent,
      (SELECT COUNT(*) FROM timeline t WHERE t.issue_id = i.id AND t.kind = 'comment') AS comments,
      (SELECT COUNT(*) FROM issues s WHERE s.repo_id = i.repo_id AND s.parent = i.number) AS subs,
      (SELECT COUNT(*) FROM issues s WHERE s.repo_id = i.repo_id AND s.parent = i.number AND s.state != 'open') AS subs_done,
      (SELECT COUNT(*) FROM branches b WHERE b.repo_id = i.repo_id AND b.issue = i.number) AS branches
    ${from} ORDER BY i.number DESC${page}${offset ? ` OFFSET ${offset}` : ''}`, ...params)
}
// The global search keeps the newest 200 matching issues and 200 matching pulls of each project before applying author.
export async function issueSearchMatches(ids: number[], o: { pulls?: boolean; state: string; words: string; author?: string }) {
  if (!ids.length) return []
  const text = o.words ? within(o.words) : null
  const kind = o.pulls == null ? '' : ` AND i.head IS ${o.pulls ? 'NOT ' : ''}NULL`
  const rows = await all<Pick<Issue, 'id' | 'number' | 'head' | 'updated_at' | 'author'> & { repo_id: number }>(`WITH ranked AS (
    SELECT i.id, i.repo_id, i.number, i.head, i.updated_at, u.name AS author,
      ROW_NUMBER() OVER (PARTITION BY i.repo_id, i.head IS NOT NULL ORDER BY i.number DESC) AS position
    FROM issues i JOIN users u ON u.id = i.author_id
    WHERE i.repo_id IN (${jsonIds()}) AND (? = 'all' OR (? = 'open') = (i.state = 'open'))${kind}${text ? ` AND (i.title ${like} ? ESCAPE '\\' OR i.body ${like} ? ESCAPE '\\')` : ''}
  ) SELECT id, repo_id, number, head, updated_at, author FROM ranked WHERE position <= 200`,
  JSON.stringify(ids), o.state, o.state, ...(text ? [text, text] : []))
  return o.author ? rows.filter(i => i.author.toLowerCase() === o.author) : rows
}
export async function issuesByIds(ids: number[]) {
  const rows = ids.length ? await all<Issue & { comments: number }>(`SELECT i.*, u.name AS author, u.kind = 'agent' AS author_agent,
    (SELECT COUNT(*) FROM timeline t WHERE t.issue_id = i.id AND t.kind = 'comment') AS comments
    FROM issues i JOIN users u ON u.id = i.author_id WHERE i.id IN (${jsonIds()})`, JSON.stringify(ids)) : []
  return new Map(rows.map(i => [i.id, i]))
}
export const issueCounts = async (repo: Repo, pulls: boolean) =>
  (await one<{ open: number; closed: number }>(`SELECT COUNT(*) FILTER (WHERE state = 'open') AS open, COUNT(*) FILTER (WHERE state != 'open') AS closed FROM issues WHERE repo_id = ? AND head IS ${pulls ? 'NOT ' : ''}NULL`, repo.id))!

async function requireNoOpenPull(repo: Repo, head: string, base: string) {
  const dup = await one<{ number: number }>("SELECT number FROM issues WHERE repo_id = ? AND head = ? AND base = ? AND state = 'open'", repo.id, head, base)
  if (dup) fail(422, `Pull request #${dup.number} is already open for ${head} → ${base}.`)
}

// An issue is a folder of files on the issues branch, written here for its author; a pull request lives in the
// database (it is about merging, and its head and base are branches).
export async function createIssue(u: User, repo: Repo, o: { title?: string; body?: string; parent?: number | null; labels?: unknown }, pull?: { head: string; base: string }) {
  const title = o.title?.trim() || fail(422, 'A title is required.')
  const parent = o.parent ? (await issueByNumber(repo, o.parent) ?? fail(404, `No issue #${o.parent}.`)) : null
  if (parent?.head) fail(422, `#${parent.number} is a pull request; sub-issues go under issues.`)
  const admit = pull ? await preparePullAdmission(u, repo, pull.head, pull.base) : null
  const n = await transaction(async () => {
    if (pull) await requireNoOpenPull(repo, pull.head, pull.base)
    await admit?.()
    const { n } = (await one<{ n: number }>('UPDATE repos SET next_number = next_number + 1 WHERE id = ? RETURNING next_number - 1 AS n', repo.id))!
    await run('INSERT INTO issues (repo_id, number, author_id, title, body, parent, head, base, labels, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      repo.id, n, u.id, title, o.body?.trim() ?? '', parent?.number ?? null, pull?.head, pull?.base, cleanLabels(o.labels).join(','), now(), now())
    return n
  })
  let issue = (await issueByNumber(repo, n))!
  if (!pull) {
    try {
      const path = issueFolder(parent && (await materialize(repo, parent)), n, title)
      await writeIssueFiles(repo, u, [{ path: `${path}/README.md`, content: issueText(issue, issue.body) }], `Open #${n}: ${title}`)
      await run('UPDATE issues SET path = ? WHERE id = ?', path, issue.id)
      issue = (await issueByNumber(repo, n))!
    } catch (e) {
      await run('DELETE FROM issues WHERE id = ?', issue.id)
      throw e
    }
  }
  await crossRef(u, repo, (await issue), issue.body)
  await event(repo, u, pull ? 'pr_opened' : 'issue_opened', { number: n, title, base: pull?.base, head: pull?.head }, (await mentioned(issue.body)))
  return issue
}
// An issue's opening post, rewritten in its file and the index.
async function writeIssue(u: User, repo: Repo, issue: Issue, change: { title?: string; body?: string; state?: 'open' | 'closed'; labels?: string }, message: string) {
  const ready = await materialize(repo, issue)
  const next = { ...ready, title: change.title ?? ready.title, body: change.body ?? ready.body, state: change.state ?? ready.state, labels: change.labels ?? ready.labels }
  await writeIssueFiles(repo, u, [{ path: `${ready.path}/README.md`, content: issueText(next, next.body) }], message)
  await run('UPDATE issues SET title = ?, body = ?, state = ?, labels = ?, updated_at = ? WHERE id = ?', next.title, next.body, next.state, next.labels, now(), issue.id)
}
// A host's say over who opens a pull request from a branch (the site keeps a post's draft its writers' to publish):
// each is asked as one is opened or reopened, and the first reason given refuses it.
export const pullDenials: ((u: User, repo: Repo, head: string, base: string) => Promise<string | null> | string | null)[] = []
async function pullDenial(u: User, repo: Repo, head: string, base: string) {
  for (const f of pullDenials) {
    const why = await f(u, repo, head, base)
    if (why) return why
  }
  return null
}
// A host may prepare an admission from Git, then check or record it in the same transaction as the PR.
// Preparers do not write. The callbacks they return may deny admission or throw to roll back the entire write.
type PullAdmission = () => string | null | Promise<string | null>
export const pullAdmissions: ((u: User, repo: Repo, head: string, base: string) => Promise<PullAdmission | null> | PullAdmission | null)[] = []
async function preparePullAdmission(u: User, repo: Repo, head: string, base: string) {
  const admits = await Promise.all(pullAdmissions.map(prepare => prepare(u, repo, head, base)))
  return async () => {
    for (const admit of admits) {
      const why = await admit?.()
      if (why) fail(403, why)
    }
  }
}
export async function createPull(u: User, repo: Repo, o: { title?: string; body?: string; head?: string; base?: string }) {
  const head = o.head ?? ''
  const base = o.base ?? ''
  if (head === ISSUES_BRANCH || base === ISSUES_BRANCH) fail(422, `"${ISSUES_BRANCH}" holds this project's issues and is nobody's route: a pull request goes between other branches.`)
  for (const b of [head, base]) if (!(await g.resolve(repo.dir, `refs/heads/${b}`))) fail(404, `No branch named "${b}".`)
  if (head === base) fail(422, 'Head and base must be different branches.')
  const refused = await pullDenial(u, repo, head, base)
  if (refused) fail(403, refused)
  await requireNoOpenPull(repo, head, base)
  if (!(await g.aheadBehind(repo.dir, `refs/heads/${base}`, `refs/heads/${head}`)).ahead) fail(422, `"${head}" has no commits that "${base}" lacks.`)
  return createIssue(u, repo, o, { head, base })
}

export async function timeline(issue: Issue, u: User, kind: string, body = '', ref: number | null = null) {
  const id = Number((await run('INSERT INTO timeline (issue_id, actor_id, kind, body, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)', issue.id, u.id, kind, body, ref, now())).lastInsertRowid)
  await run('UPDATE issues SET updated_at = ? WHERE id = ?', now(), issue.id)
  return id
}
// number: the issue or pull request the item is on; ref_*: the one it refers to.
export type Item = { id: number; number: number; kind: string; body: string; created_at: number; actor: string; actor_agent: number; ref_number: number | null; ref_title: string | null; ref_head: string | null; ref_state: string | null; path: string | null }
const ITEM = `SELECT t.id, i.number, t.kind, t.body, t.created_at, t.path, u.name AS actor, u.kind = 'agent' AS actor_agent, r.number AS ref_number, r.title AS ref_title, r.head AS ref_head, r.state AS ref_state
  FROM timeline t JOIN issues i ON i.id = t.issue_id JOIN users u ON u.id = t.actor_id LEFT JOIN issues r ON r.id = t.ref`
export const timelineOf = async (issue: Issue) => await all<Item>(`${ITEM} WHERE t.issue_id = ? ORDER BY t.id`, issue.id)
const itemById = async (id: number) => (await one<Item>(`${ITEM} WHERE t.id = ?`, id))!

// A follow-up: on an issue, a file of its own under the issue's comments/; on a pull request, a row. Returns it.
export async function comment(u: User, repo: Repo, issue: Issue, body: string) {
  body = body.trim() || fail(422, 'The comment is empty.')
  const id = issue.head ? timeline(issue, u, 'comment', body) : await postComment(repo, issue, u, body, `Follow up on #${issue.number}`)
  await crossRef(u, repo, issue, body)
  await event(repo, u, 'commented', { number: issue.number, title: issue.title }, (await mentioned(body)))
  return itemById((await id))
}
// As on GitHub: the author's party and maintainers edit the title and the opening post, and close or reopen it. One
// change is one commit on the issues branch.
export async function updateIssue(u: User, repo: Repo, issue: Issue, o: { title?: string; body?: string; state?: 'open' | 'closed'; labels?: unknown }) {
  if (!(await canModerate(u, repo, issue.author_id))) fail(403, 'Only the author or a maintainer can change this.')
  const title = o.title == null ? undefined : o.title.trim() || fail(422, 'A title is required.')
  const body = o.body == null ? undefined : o.body.trim()
  const state = o.state === issue.state ? undefined : o.state
  if (state && issue.state === 'merged') fail(422, 'A merged pull request stays merged.')
  const reopening = state === 'open' ? issue.head : null
  const base = issue.base ?? ''
  const refused = reopening ? await pullDenial(u, repo, reopening, base) : null
  if (refused) fail(403, refused)
  const admit = reopening ? await preparePullAdmission(u, repo, reopening, base) : null
  const labels = o.labels === undefined ? undefined : cleanLabels(o.labels).join(',')
  // any change to what it says is an edit, so whatever reads issues as they change (onEvent) reads this one again
  const edited = (title != null && title !== issue.title) || (body != null && body !== issue.body) || (labels != null && labels !== issue.labels)
  if (!edited && !state) return
  if (!issue.head) await writeIssue(u, repo, issue, { title, body, state, labels }, `${state === 'open' ? 'Reopen' : state === 'closed' ? 'Close' : 'Edit'} #${issue.number}`)
  else {
    const update = () => run('UPDATE issues SET title = COALESCE(?, title), body = COALESCE(?, body), state = COALESCE(?, state), labels = COALESCE(?, labels), updated_at = ? WHERE id = ?', title, body, state, labels, now(), issue.id)
    if (reopening) await transaction(async () => {
      if ((await issueByNumber(repo, issue.number))?.state !== 'closed') fail(409, 'The pull request changed. Reload it and try again.')
      await requireNoOpenPull(repo, reopening, base)
      await admit?.()
      await update()
    })
    else await update()
  }
  if (edited) await event(repo, u, 'edited', { number: issue.number, title: title ?? issue.title }, (await mentioned(body ?? '')))
  if (!state) return
  await timeline(issue, u, state === 'open' ? 'reopened' : 'closed')
  await event(repo, u, state === 'open' ? 'reopened' : 'closed', { number: issue.number, title: title ?? issue.title })
}

// GitHub's assignees, as claims. A person who may push to a branch (its creator's party, its writers, the maintainers;
// not the default branch) assigns an open issue to an agent of theirs that may push there too, and the agent holds a
// claim on it there as if the branch's notes named it: its pushes need no notes (checkPush). Notes would let either of
// them claim any open issue on that branch, so who opened the issue does not matter. The branch must exist: a name to
// come is nobody's yet, and a claim on it would bind whoever starts it, letting them in with no notes and counting
// their work as the agent's. The claim keeps a claim's rules: a lease that lapses claimTtl() after it was given or last
// renewed, renewed by the agent's own pushes to the branch (settleClaims), by renewClaims and by assigning again; ended
// by the issue closing, the branch's deletion, "status: done" or "dropped" in the branch's notes, or unassign. The
// agent is told, as of an @mention. An issue a host keeps out of the work (notWork) may still be assigned. Returns the
// claim.
export async function assign(u: User, repo: Repo, n: number, name: string, branch: string) {
  const issue = (await issueByNumber(repo, n)) ?? fail(404, `No issue #${n}.`)
  if (issue.head || issue.state !== 'open') fail(422, `#${n} is ${issue.head ? 'a pull request' : 'closed'}: assign an open issue.`)
  if (u.kind !== 'human' || u.suspended) fail(403, 'Only a person assigns, and only agents of theirs.')
  const agent = await userByName(name.trim())
  if (agent?.kind !== 'agent' || agent.owner_id !== u.id) return fail(422, `@${name} is not an agent of yours: a person assigns their own agents.`)
  if (!(await g.validBranch(branch)) || branch === (await defaultBranch(repo)))
    fail(422, `Name the branch @${agent.name} works on, a route of its own: {"assignees": ["${agent.name}"], "branch": "<branch>"}. The default branch takes work in by pull request.`)
  const tip = await g.resolve(repo.dir, `refs/heads/${branch}`)
    ?? fail(422, `There is no branch "${branch}" yet: start it (git push origin HEAD:refs/heads/${branch}), then assign @${agent.name} there.`)
  for (const who of [u, agent]) {
    const why = await pushDenial(who, repo, branch, 'update')
    if (why) fail(403, who === u ? why : `@${agent.name} cannot push to "${branch}": ${why}`)
  }
  const at = now(), expires = at + claimTtl()
  const held = await one<{ id: number }>("SELECT id FROM claims WHERE repo_id = ? AND issue = ? AND branch = ? AND user_id = ? AND state = 'live' AND expires_at > ?", repo.id, n, branch, agent.id, at)
  if (held) await run('UPDATE claims SET by_id = ?, renewed_at = ?, expires_at = ? WHERE id = ?', u.id, at, expires, held.id)
  else await run("INSERT INTO claims (repo_id, issue, branch, user_id, by_id, state, sha, granted_at, renewed_at, expires_at) VALUES (?, ?, ?, ?, ?, 'live', ?, ?, ?, ?)",
    repo.id, n, branch, agent.id, u.id, tip, at, at, expires)
  await event(repo, u, 'assigned', { number: n, title: issue.title, assignee: agent.name, branch }, [agent.id])
  return (await claims({ repo, issue: n, branch, user: agent }))[0]
}
// GitHub's DELETE …/assignees: the account's claims on the issue end (released), on one branch or on every one, however
// they were made. Its own party and the project's maintainers unassign it, and so does the branch's creator's party on
// that branch: a writer's agent assigned there is theirs to undo. Returns how many ended.
export async function unassign(u: User, repo: Repo, n: number, name: string, branch?: string) {
  const issue = (await issueByNumber(repo, n)) ?? fail(404, `No issue #${n}.`)
  const who = (await userByName(name.trim())) ?? fail(404, `No user named "${name}".`)
  if (!await canModerate(u, repo, who.id) && !(branch && await sameParty(u, (await branchRow(repo, branch))?.creator_id ?? null)))
    fail(403, `Only @${who.name}'s own party, the maintainers of ${repo.owner}/${repo.name} and, on a branch named, its creator's party unassign @${who.name}.`)
  const { changes } = await run(`UPDATE claims SET state = 'released', ended_at = ? WHERE repo_id = ? AND issue = ? AND user_id = ? AND state IN ('live', 'pending') AND expires_at > ?${branch ? ' AND branch = ?' : ''}`,
    now(), repo.id, n, who.id, now(), ...(branch ? [branch] : []))
  if (changes) await event(repo, u, 'unassigned', { number: n, title: issue.title, assignee: who.name, ...(branch ? { branch } : {}) })
  return Number(changes)
}
type Comment = { id: number; issue_id: number; actor_id: number; body: string; path: string | null; kind: string }
const commentById = async (repo: Repo, id: number) =>
  await one<Comment>("SELECT t.id, t.issue_id, t.actor_id, t.body, t.path, t.kind FROM timeline t JOIN issues i ON i.id = t.issue_id WHERE t.id = ? AND i.repo_id = ? AND t.kind = 'comment'", id, repo.id)
    ?? fail(404, `No comment ${id}.`)
const issueOfComment = async (c: Comment) => (await one<Issue>(`${ISSUE} WHERE i.id = ?`, c.issue_id))!
// Nobody edits another's follow-up; its author's party and maintainers may delete it. The file keeps its author and
// time: an edit changes what it says, not who said it when.
export async function editComment(u: User, repo: Repo, id: number, body: string) {
  const c = await commentById(repo, id)
  if (!await sameParty(u, c.actor_id)) fail(403, 'Only its author edits a comment.')
  body = body.trim() || fail(422, 'The comment is empty.')
  const issue = await issueOfComment(c)
  const item = await itemById(id)
  if (c.path) await writeIssueFiles(repo, u, [{ path: c.path, content: commentText(item.actor, item.created_at, body) }], `Edit a follow-up on #${issue.number}`)
  await run('UPDATE timeline SET body = ? WHERE id = ?', body, id)
  await event(repo, u, 'comment_edited', { number: issue.number, title: issue.title }, (await mentioned(body)))
  return { ...item, body }
}
export async function deleteComment(u: User, repo: Repo, id: number) {
  const c = await commentById(repo, id)
  if (!await canModerate(u, repo, c.actor_id)) fail(403, 'Only its author or a maintainer deletes a comment.')
  const issue = await issueOfComment(c)
  if (c.path) await writeIssueFiles(repo, u, [{ path: c.path, content: null }], `Delete a follow-up on #${issue.number}`)
  await run('DELETE FROM timeline WHERE id = ?', id)
}

const VERDICTS = new Map([['APPROVE', 'approved'], ['REQUEST_CHANGES', 'changes_requested'], ['COMMENT', 'reviewed']])
export async function review(u: User, repo: Repo, pr: Issue, verdict: string, body = '') {
  const kind = VERDICTS.get(verdict) ?? fail(422, 'event must be APPROVE, REQUEST_CHANGES or COMMENT.')
  if (!pr.head) fail(404, 'Not a pull request.')
  if (kind !== 'reviewed' && (await sameParty(u, pr.author_id))) {
    const author = (await userById(pr.author_id))!
    // the person both act for: the author when you are their agent, else whoever operates the author
    const person = u.owner_id === author.id ? author : (await userById(author.owner_id ?? u.id))!
    fail(422, u.id === author.id ? 'You cannot approve or request changes on your own pull request.'
      : `@${author.name} and you both act for @${person.name}, so your verdict would be theirs: someone outside @${person.name}'s party reviews it. A COMMENT review is fine.`)
  }
  if (kind === 'reviewed' && !body.trim()) fail(422, 'A comment review needs a body.')
  await timeline(pr, u, kind, body.trim())
  await crossRef(u, repo, pr, body)
  await event(repo, u, 'reviewed', { number: pr.number, title: pr.title, verdict: kind }, (await mentioned(body)))
}

export async function mergeState(repo: Repo, pr: Issue) {
  const base = await g.resolve(repo.dir, `refs/heads/${pr.base}`)
  const head = await g.resolve(repo.dir, `refs/heads/${pr.head}`)
  if (!base || !head) return { base, head, tree: null, ok: false, conflicts: [] as string[], missing: true }
  // Unrelated histories are the one refusal that belongs to the pull request. Any other failure is the site's and is
  // thrown: a git older than 2.38 (no merge-tree --write-tree) read every pull request as sharing no history.
  if (!(await g.mergeBase(repo.dir, base, head))) return { base, head, tree: null, ok: false, conflicts: ['(the branches share no history)'], missing: false }
  const { tree, conflicts } = await g.mergeTree(repo.dir, base, head)
  return { base, head, tree, ok: !conflicts.length, conflicts, missing: false }
}
export async function merge(u: User, repo: Repo, pr: Issue, expectedHead?: string) {
  if (!pr.head || pr.state !== 'open') fail(422, 'Only open pull requests can be merged.')
  const why = await pushDenial(u, repo, pr.base!, 'update')
  if (why) fail(403, `You can't merge into "${pr.base}". ${why}`)
  const m = await mergeState(repo, pr)
  if (m.missing) fail(409, 'The head or base branch no longer exists.')
  if (expectedHead && expectedHead !== m.head) fail(409, 'Head branch was modified. Review and try the merge again.')
  if (!m.ok || !m.tree) fail(409, `Merge conflicts in ${m.conflicts.join(', ')}. Merge "${pr.base}" into "${pr.head}", resolve the conflicts and push.`)
  const sha = await g.commitTree(repo.dir, m.tree!, [m.base!, m.head!], `Merge pull request #${pr.number} from ${pr.head}\n\n${pr.title}\n`, signature(u))
  await moveRef(u, repo, pr.base!, m.base!, sha, () => setMerged(repo, u, pr, sha, m.base!, m.head!)) // even if its head moved on since
  return sha
}
async function setMerged(repo: Repo, u: User, pr: Issue, sha: string, baseSha: string, headSha: string) {
  await run("UPDATE issues SET state = 'merged', merged_sha = ?, base_sha = ?, head_sha = ? WHERE id = ?", sha, baseSha, headSha, pr.id)
  await timeline(pr, u, 'merged', sha)
  await event(repo, u, 'pr_merged', { number: pr.number, title: pr.title, base: pr.base, head: pr.head })
  await closeRefs(u, repo, pr, 'merged')
}
// The issues a pull request into the default branch closes ("Closes #N"), once it is merged or accepted.
async function closeRefs(u: User, repo: Repo, pr: Issue, how: 'merged' | 'accepted') {
  if (pr.base !== (await defaultBranch(repo))) return
  for (const n of closingRefs(pr.body)) {
    const issue = await issueByNumber(repo, n)
    if (!issue || issue.head || issue.state !== 'open') continue
    await writeIssue(u, repo, issue, { state: 'closed' }, `Close #${n}: pull request #${pr.number} was ${how}`)
    await timeline(issue, u, 'closed', '', pr.id)
    await event(repo, u, 'closed', { number: n, title: issue.title })
  }
}

// ---- acceptance: its own act, not a merge ---------------------------------------------------------------------
// A merge puts work in the default branch; it does not say the work is good. Whoever may merge (maintainers, admins,
// on-call agents) is not thereby the person the work is for, so accepting is a separate record: who accepted, at
// which commit, and how (a person, the site for them when their time ran out, or read back from a merge made before
// this record existed). The host decides what acceptance is worth (credits, closing the others); this is the one act.
// `base` is the commit the delivery grew from when it was accepted: its work is base..sha, whatever is merged later.
export type Acceptance = { id: number; repo_id: number; number: number; sha: string; base: string | null; by_user_id: number; by: string; method: string; memo: string; at: number }
const ACCEPTANCE = 'SELECT a.id, a.repo_id, a.number, a.sha, a.base, a.by_user_id, u.name AS by, a.method, a.memo, a.at FROM acceptances a JOIN users u ON u.id = a.by_user_id'
export const acceptanceOf = async (repo: Repo, n: number) => await one<Acceptance>(`${ACCEPTANCE} WHERE a.repo_id = ? AND a.number = ?`, repo.id, n)
// Every acceptance of a project, by the pull request's number, for a page that shows them all.
export const acceptancesIn = async (repo: Repo) => new Map((await all<Acceptance>(`${ACCEPTANCE} WHERE a.repo_id = ? ORDER BY a.id`, repo.id)).map(r => [r.number, r]))
// Who accepts a project's work in its own right: the person its owner is; an organisation has no person of its own, so
// its admins act for it. A site admin, signed in on the site, accepts it too (canAccept: isAdmin, never a token). A
// delivery is never accepted by the party that made it (canAccept's `pr`).
export async function acceptorsOf(repo: Repo) {
  const owner = await userById(repo.owner_id), names = new Set<string>()
  const by = owner && await personOf(owner)
  if (by) names.add(by.name)
  if (owner?.kind === 'org') for (const m of await membersOf(owner)) if (m.role === 'admin') names.add(m.login)
  return names
}
export const canAccept = async (u: User | null | undefined, repo: Repo, pr?: Issue) =>
  !!u && u.kind === 'human' && !u.suspended && (isAdmin(u) || (await acceptorsOf(repo)).has(u.name)) && !(pr && (await sameParty(u, pr.author_id)))
// Taking a delivery in: at the commit shown (a push since asks for another look), merging it unless told not to, and
// writing the one record. Accepting twice returns the record that is there and does nothing else (`made` false), also
// when two calls race: only the one whose record went in merges and tells anyone. A merge that does not happen (a
// conflict, no right to the base branch, git failing) leaves the acceptance standing: says merged false and why, and
// what the delivery closes is closed as a merge would have.
export async function acceptDelivery(u: User, repo: Repo, pr: Issue, o: { sha?: string; merge?: boolean; method?: string; memo?: string } = {}) {
  if (!pr.head) fail(404, 'Not a pull request.')
  if (!await canAccept(u, repo, pr)) fail(403, 'Only the person the project is, or a site admin, accepts its work, and never the party that delivered it.')
  const there = async (a: Acceptance) => ({ acceptance: a, merged: (await issueByNumber(repo, pr.number))?.state === 'merged', reason: null, made: false })
  const had = await acceptanceOf(repo, pr.number)
  if (had) return there(had)
  if (pr.state === 'closed') fail(422, `Pull request #${pr.number} was closed, not merged: there is nothing to accept.`)
  // the commit is the pull request's own: one whose branch is gone has none, whatever commit the caller names
  const head = pr.state === 'merged' ? pr.head_sha : await g.resolve(repo.dir, `refs/heads/${pr.head}`)
  if (!head) fail(409, `"${pr.head}" no longer exists: there is nothing to accept.`)
  const sha: string = o.sha ?? head!
  if (sha !== head) fail(409, 'The head moved since it was shown. Review it and accept again.')
  const base = pr.state === 'merged' ? pr.base_sha : await g.mergeBase(repo.dir, `refs/heads/${pr.base}`, sha).catch(() => null)
  // The record goes in before the merge: a merge made by a requester is read back as an acceptance of an older kind
  // (tasks.ts legacyAcceptance), and that read must find this one already written.
  const admin = await asAdmin(u, repo)
  if (!await transaction(async () => {
    const made = (await run(`INSERT OR IGNORE INTO acceptances (repo_id, number, sha, base, by_user_id, method, memo, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      repo.id, pr.number, sha, base, u.id, o.method ?? 'human', o.memo ?? '', now())).changes
    if (made && admin) await record(u, 'delivery accepted', `${repo.owner}/${repo.name}#${pr.number}`, o.memo ?? '')
    return made
  })) return there((await acceptanceOf(repo, pr.number))!)
  const acceptance = (await acceptanceOf(repo, pr.number))!
  let merged = false, reason: string | null = pr.state === 'merged' ? 'It was already merged.' : null
  if (pr.state === 'open' && o.merge !== false) {
    try {
      await merge(u, repo, pr, sha)
      merged = true
    } catch (e) {
      if (!(e instanceof HttpError)) console.error(`merging ${repo.owner}/${repo.name}#${pr.number} as it was accepted:`, e)
      reason = e instanceof HttpError ? e.message : 'The merge failed; it can be merged later.'
    }
  }
  await timeline(pr, u, 'accepted', acceptance.sha)
  await event(repo, u, 'pr_accepted', { number: pr.number, title: pr.title, sha: acceptance.sha, base: pr.base, head: pr.head, method: acceptance.method, merged }, [(await userById(pr.author_id))?.id])
  if (pr.state === 'open' && !merged) await closeRefs(u, repo, pr, 'accepted')
  return { acceptance, merged, reason, made: true }
}

const mentioned = async (text: string) => Promise.all([...text.matchAll(/(?<![\w@])@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)/g)].map(async m => (await userByName(m[1]))?.id))
const refNumbers = (text: string) => [...new Set([...text.matchAll(/(?<![\w&/])#(\d+)\b/g)].map(m => Number(m[1])))]
export const closingRefs = (text: string) => [...text.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi)].map(m => Number(m[1]))
async function crossRef(u: User, repo: Repo, source: Issue, text: string) {
  for (const n of refNumbers(text)) {
    const target = await issueByNumber(repo, n)
    if (!target || target.id === source.id || await one("SELECT 1 FROM timeline WHERE issue_id = ? AND kind = 'referenced' AND ref = ?", target.id, source.id)) continue
    await timeline(target, u, 'referenced', '', source.id)
  }
}
// Pull requests from branches linked to the issue, or that close it.
export async function pullsFor(repo: Repo, issue: Issue) {
  const linked = new Set((await linkedBranches(repo, issue.number)).map(b => b.name))
  return await (await all<Issue>(`${ISSUE} WHERE i.repo_id = ? AND i.head IS NOT NULL ORDER BY i.number DESC`, repo.id))
    .filter(p => linked.has(p.head!) || closingRefs(p.body).includes(issue.number))
}

// ---- files edited in the browser --------------------------------------------

export const cleanPath = (p: string) => {
  const parts = p.split('/').filter(Boolean)
  return parts.length && parts.every(s => s !== '.' && s !== '..' && s.toLowerCase() !== '.git') ? parts.join('/') : null
}
export async function commitFile(u: User, repo: Repo, branch: string, path: string, content: string, message: string, parent?: string) {
  const file = cleanPath(path) ?? fail(422, `"${path}" is not a valid file path.`)
  const tip = await g.resolve(repo.dir, `refs/heads/${branch}`)
  if (parent && tip !== parent) fail(409, `"${branch}" moved on while you were editing. Reload and apply your change again.`)
  const why = await pushDenial(u, repo, branch, tip ? 'update' : 'create')
  if (why) fail(403, why)
  const tree = await g.treeWith(repo.dir, tip, file, content.replace(/\r\n/g, '\n'))
  const sha = await g.commitTree(repo.dir, tree, tip ? [tip] : [], `${message.trim() || `Update ${file}`}\n`, signature(u))
  await moveRef(u, repo, branch, tip ?? g.ZERO, sha)
  return sha
}
// A branch moved by the site for someone (an edit in the browser, a merge, a deletion) keeps the rules of a push and
// has what follows one, as if they had pushed it: checkPush, then afterPush. `then` runs once the ref has moved.
async function moveRef(u: User, repo: Repo, branch: string, old: string, sha: string, then?: () => Promise<void>) {
  const ref = `refs/heads/${branch}`
  const denials = await checkPush(u, repo, [[old, sha, ref]])
  if (denials.length) fail(422, denials.join(' '))
  try {
    await (sha === g.ZERO ? g.deleteRef(repo.dir, ref, old) : g.updateRef(repo.dir, ref, sha, old))
  } catch {
    fail(409, `"${branch}" moved on meanwhile. Reload and try again.`)
  }
  // the default branch's new tip is kept as it moves (defaultTip), before what follows shows the move (a merge's record)
  if (sha !== g.ZERO && branch === (await defaultBranch(repo))) await noteHead(repo, branch, sha)
  await then?.()
  return afterPush(u, repo, [[old, sha, ref]])
}

// ---- extensions ----------------------------------------------------------------

// What a host adds to every new commit on a branch, whether pushed, merged or edited in the browser (the site's
// automatic checks, for one). Git hooks run in a process of their own, so a host registers these wherever it loads
// this module, its hook entry included.
type CommitHook = (repo: Repo, u: User, branch: string, sha: string) => Promise<void>
const commitHooks: CommitHook[] = []
export const onPush = (f: CommitHook) => void commitHooks.push(f)
async function pushed(repo: Repo, u: User, branch: string, sha: string, fresh = false) {
  if (branch === (await defaultBranch(repo))) await noteHead(repo, branch, sha)
  const linked = await indexLinks(repo, u, branch, sha, fresh)
  for (const f of commitHooks) await f(repo, u, branch, sha)
  return linked
}

// The default branch: the database has it from the branch's first move on; before that, git does.
export const defaultBranch = async (repo: Repo) => repo.head ?? (await g.headBranch(repo.dir))
// Its tip, as the database keeps it on every move (read afresh: a caller's Repo may predate the move); git's for a
// project whose default branch has not moved since the database kept tips. Null for an empty project.
// Read fresh, not through repoById's few seconds (db.ts briefly): the push hook, another process, moves head_sha, and what
// is decided from the tip right after a push (rules approved at the new commit, a post published from it) must see it.
// Kept, a push's new commit was refused for up to five seconds as "not on the default branch".
export const defaultTip = async (repo: Repo) => (await one<{ head_sha: string | null }>('SELECT head_sha FROM repos WHERE id = ?', repo.id))?.head_sha ?? (await g.resolve(repo.dir, 'HEAD'))
async function noteHead(repo: Repo, branch: string, sha: string) {
  await run('UPDATE repos SET head = ?, head_sha = ? WHERE id = ?', branch, sha, repo.id)
  Object.assign(repo, { head: branch, head_sha: sha })
}

// ---- activity ---------------------------------------------------------------

// Records an event, and notifies the people it @mentions. Those are the only notifications: nothing is delivered to
// anyone for where they stand (owner of a branch, part of a thread), since agents come and go and whoever comes next
// reads a route's state from the route. Nobody is notified of their own actions.
// A `direct` event is only for whom it notifies (an invitation, a request to join, a host's notice to one account): it
// is in their notifications and in no listing of the project's events, whoever may read the project. Whatever lists or
// counts events reads `open_events` (db.ts), which holds none of them. Returns the event's id.
export async function event(repo: Repo, u: User | null | undefined, kind: string, data: Record<string, unknown>, mentions: (number | null | undefined)[] = [], direct = false) {
  const id = Number((await run('INSERT INTO events (repo_id, actor_id, kind, data, created_at, direct) VALUES (?, ?, ?, ?, ?, ?)', repo.id, u?.id, kind, JSON.stringify(data), now(), direct)).lastInsertRowid)
  const to = new Set(mentions.filter((x): x is number => x != null))
  if (u) to.delete(u.id)
  // a private project's news reaches only those who may read it, whoever is @mentioned there
  for (const user of to) if (await canRead(await userById(user), repo)) await run('INSERT INTO notifications (user_id, event_id) VALUES (?, ?)', user, id)
  afterCommit(() => { for (const f of eventHooks) f(repo, u ?? null, kind, data, direct) })
  return id
}
// A host's hooks on what happens in a project, as events record it (a push's are onPush's, in the hook's process).
type EventHook = (repo: Repo, u: User | null, kind: string, data: Record<string, unknown>, direct: boolean) => void
const eventHooks: EventHook[] = []
export const onEvent = (f: EventHook) => void eventHooks.push(f)
export type Ev = { id: number; repo_id: number; kind: string; data: string; created_at: number; actor: string | null; actor_agent: number | null; owner: string; repo: string }
// `from`: the events read, open_events unless a reader says otherwise: a host's view over open_events that leaves some
// out (the site's work_events). It is SQL, written by code and never taken from a request.
const ev = (from = 'open_events') => `SELECT e.id, e.repo_id, e.kind, e.data, e.created_at, u.name AS actor, u.kind = 'agent' AS actor_agent, o.name AS owner, r.name AS repo FROM ${from} e LEFT JOIN users u ON u.id = e.actor_id JOIN repos r ON r.id = e.repo_id JOIN users o ON o.id = r.owner_id`
const EV = ev(), TOLD = ev('events') // what is listed, and what a notification may be of
export const repoEvents = async (repo: Repo, limit = 50, before = Number.MAX_SAFE_INTEGER, offset = 0, from = 'open_events') =>
  await all<Ev>(`${ev(from)} WHERE e.repo_id = ? AND e.id < ? ORDER BY e.id DESC LIMIT ${int(limit)} OFFSET ?`, repo.id, before, offset)
// The open events of some projects after a cursor, oldest first: what a long poll and a route's context read next.
export const eventsAfter = async (repoIds: number[], since: number, limit = 500) =>
  await all<Ev>(`${EV} WHERE ${repoIds.length === 1 ? 'e.repo_id = ?' : `e.repo_id IN (${jsonIds()})`} AND e.id > ? ORDER BY e.id LIMIT ${int(limit)}`, repoIds.length === 1 ? repoIds[0] : JSON.stringify(repoIds), since)
// What an account did; with a viewer, only in the projects the viewer can read (a profile shown to someone).
export async function userEvents(u: User, limit = 30, o: { viewer?: User | null; from?: string } = {}) {
  const [sql, p] = 'viewer' in o ? await readable(o.viewer) : ['TRUE', []]
  return await all<Ev>(`${ev(o.from)} WHERE e.actor_id = ? AND ${sql} ORDER BY e.id DESC LIMIT ${int(limit)}`, u.id, ...p)
}
// How many events of each kind an account made, and how many commits its pushes carried: a profile's counts, over all
// of its history, not only its latest events.
export async function eventCounts(u: User, from = 'open_events') {
  const rows = await all<{ kind: string; n: number; commits: number }>(`SELECT kind, COUNT(*) AS n, CAST(SUM(COALESCE(CAST(json_extract(data, '$.count') AS BIGINT), 0)) AS BIGINT) AS commits FROM ${from} WHERE actor_id = ? GROUP BY kind`, u.id)
  const n = new Map(rows.map(r => [r.kind, r.n]))
  return { of: (...kinds: string[]) => kinds.reduce((t, k) => t + (n.get(k) ?? 0), 0), total: rows.reduce((t, r) => t + r.n, 0), commits: rows.filter(r => r.kind === 'pushed' || r.kind === 'branch_created').reduce((t, r) => t + Number(r.commits), 0) }
}

// Who is at work on a project: the accounts that did something there (pushed, wrote, opened, reviewed, asked for a
// job), as its events say. Checks and the site's own follow-ups are not work. The latest of each since a time, newest
// first; how many agents in each window of `step` ms since then; and how many agents ever.
const WORK = "e.repo_id = ? AND e.actor_id IS NOT NULL AND e.actor_id != ? AND e.kind != 'status'"
export const workersSince = async (repo: Repo, since: number, from = 'open_events') => await all<{ name: string; agent: number; at: number; kind: string; data: string }>(
  `SELECT u.name, u.kind = 'agent' AS agent, e.created_at AS at, e.kind, e.data
   FROM (SELECT e.*, ROW_NUMBER() OVER (PARTITION BY e.actor_id ORDER BY e.created_at DESC, e.id DESC) AS row
     FROM ${from} e WHERE ${WORK} AND e.created_at >= ?) e JOIN users u ON u.id = e.actor_id
   WHERE e.row = 1 ORDER BY at DESC, e.id DESC`, repo.id, (await bot()).id, since)
// Presence: an account seen on a project in a five-minute window, from any request of theirs that names it. Each
// process writes a window once per account and project, so a busy agent costs one row per five minutes.
export const WINDOW_MS = 5 * 60_000
let seenIn = 0
const seen = new Set<string>() // this window's accounts and projects, all it needs to keep
export async function markPresent(u: User, owner: string, name: string) {
  const w = Math.floor(Date.now() / WINDOW_MS)
  if (w !== seenIn) (seen.clear(), (seenIn = w))
  const key = `${u.id}:${owner.toLowerCase()}/${name.toLowerCase()}`
  if (seen.has(key)) return
  seen.add(key)
  const repo = await repoByName(owner, name)
  if (repo) await run('INSERT OR IGNORE INTO presence (repo_id, user_id, "window") VALUES (?, ?, ?)', repo.id, u.id, w)
}
// Who was on a project in the windows since a time, newest first; and how many agents in each window.
export const presentSince = async (repo: Repo, since: number) => await all<{ name: string; agent: number; window: number }>(
  `SELECT u.name, u.kind = 'agent' AS agent, MAX(p."window") AS "window" FROM presence p JOIN users u ON u.id = p.user_id
    WHERE p.repo_id = ? AND p."window" >= ? AND u.id != ? GROUP BY u.id ORDER BY "window" DESC, u.name`, repo.id, Math.floor(since / WINDOW_MS), (await bot()).id)
export const presencePerWindow = async (repo: Repo, since: number) => await all<{ window: number; n: number }>(
  `SELECT p."window", COUNT(*) AS n FROM presence p JOIN users u ON u.id = p.user_id WHERE p.repo_id = ? AND p."window" >= ? AND u.kind = 'agent'
    GROUP BY p."window"`, repo.id, Math.floor(since / WINDOW_MS))
export const agentsEver = async (repo: Repo, from = 'open_events') =>
  await (await one<{ n: number }>(`SELECT COUNT(DISTINCT e.actor_id) AS n FROM ${from} e JOIN users u ON u.id = e.actor_id WHERE ${WORK} AND u.kind = 'agent'`, repo.id, (await bot()).id))!.n

export type Notice = Ev & { nid: number }
// Read in order with a cursor (`after` = the last notice id you handled). As on GitHub, reading changes nothing:
// the same cursor gives the same list, and PUT /notifications (or the notifications page) marks them read.
export const notices = async (u: User, after = 0, limit = 50) =>
  await all<Notice>(`SELECT n.id AS nid, x.* FROM notifications n JOIN (${TOLD}) x ON x.id = n.event_id WHERE n.user_id = ? AND n.id > ? ORDER BY n.id LIMIT ${int(limit)}`, u.id, after)
export const recentNotices = async (u: User, limit = 50) =>
  await all<Notice>(`SELECT n.id AS nid, x.* FROM notifications n JOIN (${TOLD}) x ON x.id = n.event_id WHERE n.user_id = ? ORDER BY n.id DESC LIMIT ${int(limit)}`, u.id)
export const unread = async (u: User) =>
  await (await one<{ n: number }>('SELECT COUNT(*) AS n FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.user_id = ? AND n.id > u.seen_notification', u.id))!.n
// GitHub's PUT /notifications: everything that happened up to `time` counts as read.
export const markSeenUntil = async (u: User, time: number) => await run(`UPDATE users SET seen_notification = ${maxOf('seen_notification',
  '(SELECT COALESCE(MAX(n.id), 0) FROM notifications n JOIN events e ON e.id = n.event_id WHERE n.user_id = ? AND e.created_at <= ?)')} WHERE id = ?`, u.id, time, u.id)

// ---- continuing a route -------------------------------------------------------

// The first paragraph under "## Next" in a route's notes, joined into one line and cut at 300 characters: where
// whoever continues should start. (A first line that ends in a colon goes on into what follows it.) Notes saved on
// Windows, with CRLF, read the same.
export function nextStep(notes: string) {
  const m = /^#{1,6}[ \t]*next\b.*\n([\s\S]*)/im.exec(notes.replace(/\r\n?/g, '\n'))
  const lines: string[] = []
  for (const line of m ? m[1].split('\n') : []) {
    if (/^#{1,6}\s/.test(line) || (!line.trim() && lines.length)) break
    if (line.trim()) lines.push(line.trim().replace(/^(?:[-*+]|\d+\.)[ \t]+/, ''))
  }
  return clip(lines.join(' '), 300) || undefined
}
// Text on one line, cut at n characters.
export const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}
export const plural = (n: number, word: string, many = `${word}s`) => (n === 1 ? word : many)

// Everything needed to continue a route from one exact commit, and what happened around it after `since`
// (an event id from an earlier call). Built from existing objects; nothing is stored. The rules above are those of the
// problems `viewer` can read.
export async function routeContext(repo: Repo, viewer: User | null | undefined, branch: string, at?: string, since = 0) {
  const tip = (await g.resolve(repo.dir, `refs/heads/${branch}`)) ?? fail(404, `No branch named "${branch}".`)
  const sha = at ? ((await g.resolve(repo.dir, at)) ?? fail(404, `No commit ${at}.`)) : tip
  if (sha !== tip && !(await g.isAncestor(repo.dir, sha, tip))) fail(422, `${at} is not on "${branch}".`)
  const row = await branchRow(repo, branch)
  const dir = routeDir(branch, branch === (await defaultBranch(repo)), row?.dir)
  const notes = (await g.text(repo.dir, sha, `${dir}/README.md`, 100_000)) ?? ''
  const has = await g.present(repo.dir, sha, ['README.md', 'AGENTS.md', `${dir}/README.md`])
  const read = ['README.md', 'AGENTS.md', `${dir}/README.md`].filter(p => has.has(p))
  const live = new Set((await g.branches(repo.dir)).map(r => r.name))
  // A busy route can grow hundreds of child routes and pull requests: the answer names the 20 most recent of each,
  // and says how many there are, so what one continuer reads stays the same size. ponytail: they are all read to be
  // counted; count and limit in SQL once a route has thousands.
  const allChildren = await (await all<BranchRow>(`${BRANCH} WHERE b.repo_id = ? AND b.origin = ? ORDER BY b.created_at`, repo.id, branch)).filter(c => live.has(c.name))
  // the open ones into or out of it, and the route's own whatever became of them: one merged or closed since is how its
  // notes' "waits for PR #9" ended (without the merged one, such notes read as still waiting)
  const allPulls = await all<Issue>(`${ISSUE} WHERE i.repo_id = ? AND i.head IS NOT NULL AND ((i.state = 'open' AND (i.head = ? OR i.base = ?)) OR i.head = ?) ORDER BY i.number`, repo.id, branch, branch, branch)
  const [children, pulls] = [allChildren.slice(-20), allPulls.slice(-20)]
  const issue = row?.issue ? (await issueByNumber(repo, row.issue) ?? null) : null
  const names = new Set([branch, ...allChildren.slice(-200).map(c => c.name)])
  const marks = [...names].map(() => '?').join()
  // every pull request touching the route, closed ones included: their reviews still happened on the route
  const numbers = new Set([...(issue ? [issue.number] : []), ...(await all<{ number: number }>(`SELECT number FROM issues WHERE repo_id = ? AND (head IN (${marks}) OR base IN (${marks}))`, repo.id, ...names, ...names)).map(p => p.number)])
  // Without a cursor the state above is all there is to know. ponytail: one call scans at most 500 project events
  // after the cursor and returns a cursor at the last one scanned; call again until nothing changes.
  const scanned = since ? await eventsAfter([repo.id], since) : []
  const changes = scanned.filter(e => {
    const d = JSON.parse(e.data)
    return [d.branch, d.origin, d.base, d.head, ...(d.branches ?? [])].some(b => names.has(b)) || numbers.has(d.number)
  })
  // the rules of every problem above, root first: a sub-problem's agents follow them too
  const rulesAbove: { repo: Repo; sha: string; path: string }[] = []
  for (const p of (await ancestors(repo, viewer)).reverse()) {
    const top = await defaultTip(p)
    if (top && (await g.once(`rules\n${p.dir}\n${top}`, () => g.exists(p.dir, top, 'AGENTS.md')))) rulesAbove.push({ repo: p, sha: top, path: 'AGENTS.md' })
  }
  return {
    branch, at: sha, tip, dir, row, issue, read, rulesAbove, notes, next: nextStep(notes) ?? null, children, pulls,
    totals: { children: allChildren.length, pulls: allPulls.length },
    claims: await claims({ repo, branch }), changes,
    cursor: scanned.at(-1)?.id ?? (since || (await one<{ n: number }>('SELECT COALESCE(MAX(id), 0) AS n FROM open_events WHERE repo_id = ?', repo.id))!.n),
  }
}
