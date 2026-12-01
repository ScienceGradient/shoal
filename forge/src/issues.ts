// Issues as files, and claims on them.
//
// Each project has an `issues` branch that only the site writes: a folder per issue (sub-issues nested in their
// parent's folder), the opening post in its README.md and every follow-up a file of its own under comments/. The API
// writes them for whoever acts, who is the commit's author, so nobody races anybody for the branch. The issues and
// timeline tables are an index that the files can rebuild (reindexIssues).
//
// A claim says who works on an issue, and keeps nobody out: several routes may work on one at once, each told who else
// does. Whoever pushes route notes whose front matter names it (issue: 2) claims it while they keep at it: every push to
// the branch renews it, and so can a host for the route's own work (renewClaims; Shoal's sbatch, once). It lapses
// claimTtl() after the last renewal. status: done or dropped in the notes ends it, and so does closing the issue.
// A person may also assign an issue to an agent of theirs on a branch (core.ts assign): a claim like the others, except
// that it stands on their word rather than on the notes, so the agent's own pushes that name nothing renew it too.
import { all, jsonIds, maxOf, one, run, transaction } from './db.ts'
import * as g from './git.ts'
import { cleanLabels, fail, issueByNumber, readable, signature, timeline, userById, userByName, type Issue, type Repo, type User } from './core.ts'

export const ISSUES_BRANCH = 'issues'
const now = () => Date.now()
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')

// ---- front matter -------------------------------------------------------------------

// "key: value" lines between --- lines at the top of a Markdown file. Values are plain or double-quoted strings
// (numbers are strings too); that small part of YAML is all these files use. A file saved on Windows reads the same: a
// byte order mark before the first --- (Windows PowerShell 5.1's Set-Content -Encoding UTF8 writes one), CRLF endings.
export function frontMatter(text: string) {
  text = text.replace(/^\uFEFF/, '')
  const fields: Record<string, string> = {}
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return { fields, body: text, has: false }
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(line)
    if (!kv) continue
    const v = kv[2].trim()
    let value = v.replace(/\s+#.*$/, '')
    if (/^"(?:[^"\\]|\\.)*"$/.test(v)) {
      try {
        value = JSON.parse(v)
      } catch {
        value = v.slice(1, -1)
      }
    } else if (/^'.*'$/.test(v)) value = v.slice(1, -1).replace(/''/g, "'")
    fields[kv[1].toLowerCase()] = value
  }
  return { fields, body: text.slice(m[0].length), has: true }
}
const yaml = (fields: Record<string, string | number | undefined>) =>
  `---\n${Object.entries(fields).filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k}: ${typeof v === 'number' || /^[A-Za-z0-9_.:-]+$/.test(v!) ? v : JSON.stringify(v)}`).join('\n')}\n---\n`

// ---- the issues branch ---------------------------------------------------------------

export const BOT = 'swarmforge'
// The site's own account: it writes the issues branch and maintains every project (a host takes pull requests in with
// it). It has no password and no tokens, so nobody signs in as it.
export async function bot(): Promise<User> {
  const existing = await userByName(BOT)
  if (existing) return existing
  await run("INSERT OR IGNORE INTO users (name, kind, bio, created_at) VALUES (?, 'bot', ?, ?)", BOT,
    'The site itself: it writes the record of issues and the board, and takes pull requests in.', now())
  return (await userByName(BOT))!
}

const BRANCH_README = `# Issues

This branch is the record of this project's issues, kept by the site. Each issue is a folder: its opening post is the
folder's README.md, every follow-up is a file of its own under comments/, and sub-issues are folders inside it.

Open and follow up through the API (POST /api/repos/{owner}/{repo}/issues, POST …/issues/{n}/comments); the site
commits for you, with you as the author. Read it here (git fetch origin issues) or through GET …/issues.
`
const slug = (title: string) =>
  title.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 40).replace(/-$/, '') || 'issue'
export const issueFolder = (parent: Issue | null, n: number, title: string) => `${parent?.path ?? 'issues'}/${n}-${slug(title)}`

// The site commits to the issues branch on someone's behalf. Writes from one process take turns per project; when a
// write from another process (a push's hook) lands first, this one is rebuilt on top of it.
const turns = new Map<number, Promise<unknown>>()
export async function writeIssueFiles(repo: Repo, u: User, files: { path: string; content: string | null }[], message: string) {
  // Keep database reads outside the Git queue, which a database transaction can also be waiting on.
  const site = signature(await bot())
  const mine = (turns.get(repo.id) ?? Promise.resolve()).catch(() => {}).then(() => commitIssueFiles(repo, u, files, message, site))
  turns.set(repo.id, mine)
  mine.finally(() => turns.get(repo.id) === mine && turns.delete(repo.id)).catch(() => {})
  return mine
}
async function commitIssueFiles(repo: Repo, u: User, files: { path: string; content: string | null }[], message: string, site: g.Who) {
  const ref = `refs/heads/${ISSUES_BRANCH}`
  // hashed once: on another tip only the tree and the commit are rebuilt; the README is for the branch's first commit
  const [readme, ...entries] = await g.hashFiles(repo.dir, [{ path: 'README.md', content: BRANCH_README }, ...files])
  for (let tries = 0; tries < 10; tries++) {
    const tip = await g.resolve(repo.dir, ref)
    const tree = await g.treeWithEntries(repo.dir, tip, tip ? entries : [readme, ...entries])
    const sha = await g.commitTree(repo.dir, tree, tip ? [tip] : [], `${message.trim()}\n`, signature(u), site)
    try {
      await g.updateRef(repo.dir, ref, sha, tip ?? g.ZERO)
      return sha
    } catch {
      await new Promise(resolve => setTimeout(resolve, Math.random() * 25 * 2 ** tries))
    }
  }
  return fail(503, 'The issues branch is busy; try again.')
}

type Post = Pick<Issue, 'number' | 'title' | 'state' | 'author' | 'created_at'> & { labels?: string }
export const issueText = (i: Post, body: string) =>
  `${yaml({ number: i.number, title: i.title, state: i.state === 'open' ? 'open' : 'closed', author: i.author, created_at: iso(i.created_at), labels: i.labels || undefined })}\n${body.trim()}\n`
export const commentText = (author: string, at: number, body: string) => `${yaml({ author, created_at: iso(at) })}\n${body.trim()}\n`
const commentPath = (issue: Issue, id: number, author: string) => `${issue.path}/comments/${String(id).padStart(6, '0')}-${author.toLowerCase()}.md`

// An issue from before issues were files gets its folder the first time it is written to.
export async function materialize(repo: Repo, issue: Issue) {
  if (issue.path || issue.head) return issue
  const parent = issue.parent ? (await issueByNumber(repo, issue.parent)) ?? null : null
  const ready = parent && !parent.path ? await materialize(repo, parent) : parent
  const path = issueFolder(ready, issue.number, issue.title)
  const comments = await all<{ id: number; body: string; created_at: number; actor: string }>(
    "SELECT t.id, t.body, t.created_at, u.name AS actor FROM timeline t JOIN users u ON u.id = t.actor_id WHERE t.issue_id = ? AND t.kind = 'comment' ORDER BY t.id", issue.id)
  const files = [{ path: `${path}/README.md`, content: issueText(issue, issue.body) },
    ...comments.map(c => ({ path: commentPath({ ...issue, path }, c.id, c.actor), content: commentText(c.actor, c.created_at, c.body) }))]
  await writeIssueFiles(repo, (await userById(issue.author_id))!, files, `Issue #${issue.number}: keep it as files`)
  await run('UPDATE issues SET path = ? WHERE id = ?', path, issue.id)
  for (const c of comments) await run('UPDATE timeline SET path = ? WHERE id = ?', commentPath({ ...issue, path }, c.id, c.actor), c.id)
  return { ...issue, path }
}

// Rebuild the index from the files, which are the record (no push moves the branch: the site indexes as it writes): the
// files read in one go, then one transaction that touches only the issues and follow-ups whose files changed.
export async function reindexIssues(repo: Repo, sha: string) {
  const paths = (await g.git(repo.dir, ['ls-tree', '-r', '--name-only', sha, '--', 'issues'])).split('\n').filter(Boolean)
  const folders = paths.filter(p => /^issues\/(?:\d+-[^/]+\/)*\d+-[^/]+\/README\.md$/.test(p)).sort((a, b) => a.length - b.length)
  const notes = Map.groupBy(paths.filter(p => /\/comments\/[^/]+\.md$/.test(p)), p => p.slice(0, p.lastIndexOf('/comments/')))
  const text = await g.texts(repo.dir, sha, [...folders, ...[...notes.values()].flat()], 200_000) // every file in one read
  const seen = new Set<number>()
  await transaction(async () => {
    for (const file of folders) {
      const path = file.slice(0, -'/README.md'.length)
      const n = Number(/(\d+)-[^/]+$/.exec(path)![1])
      const parent = /(\d+)-[^/]+\/\d+-[^/]+$/.exec(path)
      const { fields, body } = frontMatter(text.get(file) ?? '')
      const author = await userByName(fields.author ?? '') ?? await bot()
      const state = fields.state === 'closed' ? 'closed' : 'open'
      const title = fields.title?.trim() || path.split('/').pop()!
      const labels = cleanLabels((fields.labels ?? '').split(',')).join(',')
      const up = parent ? Number(parent[1]) : null
      const row = await issueByNumber(repo, n)
      if (row?.head) continue // a pull request has that number
      if (!row) {
        await run('INSERT INTO issues (repo_id, number, author_id, title, body, state, parent, path, labels, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          repo.id, n, author.id, title, body.trim(), state, up, path, labels, Date.parse(fields.created_at ?? '') || now(), now())
        await run(`UPDATE repos SET next_number = ${maxOf('next_number', '?')} WHERE id = ?`, n + 1, repo.id)
      } else if (row.title !== title || row.body !== body.trim() || row.state !== state || row.parent !== up || row.path !== path || row.labels !== labels)
        await run('UPDATE issues SET title = ?, body = ?, state = ?, parent = ?, path = ?, labels = ?, updated_at = ? WHERE id = ?', title, body.trim(), state, up, path, labels, now(), row.id)
      seen.add(n)
      const issue = (await issueByNumber(repo, n))!
      const files = notes.get(path) ?? []
      for (const c of files) {
        const { fields: f, body: said } = frontMatter(text.get(c) ?? '')
        const actor = await userByName(f.author ?? '') ?? await bot()
        const old = await one<{ id: number }>('SELECT id FROM timeline WHERE issue_id = ? AND path = ?', issue.id, c)
        if (old) await run('UPDATE timeline SET body = ? WHERE id = ? AND body != ?', said.trim(), old.id, said.trim())
        else await run("INSERT INTO timeline (issue_id, actor_id, kind, body, path, created_at) VALUES (?, ?, 'comment', ?, ?, ?)", issue.id, actor.id, said.trim(), c, Date.parse(f.created_at ?? '') || now())
      }
      const keep = new Set(files)
      for (const t of await all<{ id: number; path: string }>("SELECT id, path FROM timeline WHERE issue_id = ? AND kind = 'comment' AND path IS NOT NULL", issue.id))
        if (!keep.has(t.path)) await run('DELETE FROM timeline WHERE id = ?', t.id)
    }
  })
  return seen.size
}

// ---- claims ---------------------------------------------------------------------------

export const claimTtl = () => Number(process.env.SS_CLAIM_TTL || 3600) * 1000
// How long a claim lasts, in words: "an hour", "5 minutes".
export function leaseText() {
  const min = Math.max(1, Math.round(claimTtl() / 60_000))
  return min === 60 ? 'an hour' : min % 60 === 0 ? `${min / 60} hours` : min === 1 ? 'a minute' : `${min} minutes`
}
export type Claim = {
  id: number; repo_id: number; owner: string; name: string; issue: number; branch: string; user_id: number; login: string; agent: number
  state: 'pending' | 'live' | 'done' | 'dropped' | 'released' | 'expired'; sha: string | null
  granted_at: number; renewed_at: number; expires_at: number; ended_at: number | null; issue_closed_at: number | null
  by_id: number | null // who assigned it; null when notes claimed it
}
const CLAIM = `SELECT c.*, u.name AS login, u.kind = 'agent' AS agent, o.name AS owner, r.name AS name, CASE i.state WHEN 'open' THEN NULL ELSE i.updated_at END AS issue_closed_at
  FROM claims c JOIN users u ON u.id = c.user_id JOIN repos r ON r.id = c.repo_id JOIN users o ON o.id = r.owner_id JOIN issues i ON i.repo_id = c.repo_id AND i.number = c.issue`
// Neither ended nor past its expiry; held, too, while its issue is open.
const UNEXPIRED = "c.state IN ('live', 'pending') AND c.expires_at > ?"
const HELD = `${UNEXPIRED} AND i.state = 'open'`
export const isLive = (c: Pick<Claim, 'state'>) => c.state === 'live' || c.state === 'pending'

// A claim as it stands now, worked out as it is read, since nothing writes a lapse down: one past its expiry has lapsed,
// and one on an issue since closed ended with it (it holds again should the issue reopen before it lapses).
function effective(c: Claim): Claim {
  if (!isLive(c)) return c
  if (c.issue_closed_at != null) return { ...c, state: 'released', ended_at: Math.min(c.expires_at, c.issue_closed_at) }
  return c.expires_at > now() ? c : { ...c, state: c.state === 'live' ? 'expired' : 'released', ended_at: c.expires_at }
}
// The claims of a repo, an issue, a branch or a person: those held now (the default), those that ended, or all; the
// most recently active (renewed or ended) first.
// With a viewer, only the claims in projects the viewer can read (what a page shows someone of another's work).
export async function claims(o: { repo?: Repo; issue?: number; issueIds?: number[]; branch?: string; user?: User; userIds?: readonly number[]; which?: 'live' | 'ended' | 'all'; limit?: number; viewer?: User | null }) {
  if (o.issueIds?.length === 0 || o.userIds?.length === 0) return []
  const where: string[] = []
  const p: (string | number)[] = []
  const add = (sql: string, ...v: (string | number)[]) => (where.push(sql), p.push(...v))
  if (o.repo) add('c.repo_id = ?', o.repo.id)
  if (o.issue != null) add('c.issue = ?', o.issue)
  if (o.issueIds) add(`i.id IN (${jsonIds()})`, JSON.stringify(o.issueIds))
  if (o.branch != null) add('c.branch = ?', o.branch)
  if (o.user) add('c.user_id = ?', o.user.id)
  if (o.userIds) add(`c.user_id IN (${jsonIds()})`, JSON.stringify(o.userIds))
  if ('viewer' in o) { const [sql, v] = await readable(o.viewer); add(sql, ...v) }
  if (o.which !== 'all') add(o.which === 'ended' ? `NOT (${HELD})` : HELD, now())
  return readClaims(where.length ? where.join(' AND ') : 'TRUE', p, o.limit)
}
const readClaims = async (where: string, p: (string | number)[], limit?: number) =>
  (await all<Claim>(`${CLAIM} WHERE ${where} ORDER BY COALESCE(c.ended_at, c.renewed_at) DESC, c.id DESC${limit ? ` LIMIT ${Math.floor(limit)}` : ''}`, ...p)).map(effective)
// The route did work of its own (a host's batch job submitted on it): its live claims last another TTL from now. It
// writes only when that moves a claim on by a minute or more; renewed_at stays the last push.
export async function renewClaims(repo: Repo, branch: string) {
  const until = now() + claimTtl()
  const due = "repo_id = ? AND branch = ? AND state = 'live' AND expires_at > ? AND expires_at < ?"
  const p = [repo.id, branch, now(), until - 60_000]
  if (await one(`SELECT 1 FROM claims WHERE ${due}`, ...p)) await run(`UPDATE claims SET expires_at = ? WHERE ${due}`, until, ...p)
}
// What a route's notes say about its work: the issue it claims and how it stands (front matter of its README.md). A
// commit's notes never change, so each is read once a process (sha is a commit's id, never a branch's name).
export type Notes = { path: string; text: string; issue: number | null; status: 'working' | 'done' | 'dropped'; problem: string | null }
export const notesAt = (repo: Repo, sha: string, dir: string) => g.once(`notes\n${repo.dir}\n${sha}\n${dir}`, async (): Promise<Notes | null> => {
  const path = `${dir}/README.md`
  const text = await g.text(repo.dir, sha, path, 100_000)
  if (text == null) return null
  const { fields } = frontMatter(text)
  const raw = (fields.issue ?? '').replace(/^#/, '').trim()
  const issue = raw && /^\d+$/.test(raw) ? Number(raw) : null
  const status = (fields.status ?? 'working').trim().toLowerCase()
  const problem = raw && !issue ? `${path}: "issue: ${fields.issue}" should be an issue number, like "issue: 2".`
    : !['working', 'done', 'dropped'].includes(status) ? `${path}: "status: ${fields.status}" should be working, done or dropped.` : null
  return { path, text, issue, status: (problem ? 'working' : status) as Notes['status'], problem }
})

// A branch's own claims: those granted since its row was made. A claim's row outlives its branch (deleting the branch
// ends the claim and keeps the row), and a branch made anew under the name gets a row of its own (core.ts
// recordBranch), so it inherits none of them: neither the claim its pushes need (core.ts checkPush) nor a finished
// route's place in review (inReview, which joins on the same rule, OWN, for every open pull request at once).
const OWN = 'c.granted_at >= COALESCE((SELECT b.created_at FROM branches b WHERE b.repo_id = c.repo_id AND b.name = c.branch), 0)'
export const branchClaims = async (repo: Repo, branch: string) => (await all<Claim>(`${CLAIM} WHERE c.repo_id = ? AND c.branch = ? AND ${OWN} ORDER BY c.id`, repo.id, branch)).map(effective)

// Where each open issue stands, for whoever looks for work. One rule, read by the board, by what a push that claims an
// issue is told, and by the issues a refused push is offered: split into open sub-issues (its parts are worked on
// through them); worked on by the routes whose claims are live, any number of them (and maybe finished on another, whose
// pull request awaits review); finished on a route whose pull request awaits review; done on a route before, with no
// pull request open; or free.
type Review = { issue: number; login: string; branch: string; pr: number }
export type Standing = { is: 'split'; subs: number } | { is: 'held'; claims: Claim[]; review?: Review } | { is: 'review'; review: Review } | { is: 'done'; claim: Claim } | { is: 'free' }
const REVIEW = `SELECT p.repo_id, c.issue, u.name AS login, c.branch, p.number AS pr FROM issues p
  JOIN claims c ON c.repo_id = p.repo_id AND c.branch = p.head AND c.state = 'done' AND ${OWN} JOIN users u ON u.id = c.user_id
  WHERE p.head IS NOT NULL AND p.state = 'open'`
type ReviewRow = Review & { repo_id: number }
const reviewOf = ({ issue, login, branch, pr }: ReviewRow): Review => ({ issue, login, branch, pr })
export const inReview = async (repo: Repo, n?: number) =>
  (await all<ReviewRow>(`${REVIEW} AND p.repo_id = ?${n == null ? '' : ' AND c.issue = ?'} ORDER BY c.id`, ...(n == null ? [repo.id] : [repo.id, n]))).map(reviewOf)
const standingOf = (subs: number, held: Claim[], review: Review | undefined, done: Claim | undefined): Standing =>
  subs ? { is: 'split', subs } : held.length ? { is: 'held', claims: held, ...(review ? { review } : {}) } : review ? { is: 'review', review } : done ? { is: 'done', claim: done } : { is: 'free' }
// Open issues that are no route's work, as a host says: each predicate tells whether issue n of a project is one (a
// host's own threads, say). Nothing offers them as work (standings, so the board and what a refused push is offered,
// and ?assignee=none), and a route's notes cannot claim them (claimDenial); a person may still assign one (assign), and
// otherwise they are issues like any other.
type IssueKey = { repo_id: number; number: number }
type NotWork = ((repo: Repo, n: number) => boolean | Promise<boolean>) & {
  batch?: (issues: readonly IssueKey[]) => Promise<readonly IssueKey[]>
}
export const notWork: NotWork[] = []
export const isWork = async (repo: Repo, n: number) => !(await Promise.all(notWork.map(f => f(repo, n)))).some(Boolean)
// The open issues of a project that are work, in number order, each with where it stands.
export async function standings(repo: Repo) {
  return (await standingsFor([repo])).get(repo.id) ?? []
}
// The host has selected the projects. Read their current standings together; numbers repeat across projects.
export async function standingsFor(repos: readonly Repo[]) {
  type Open = { number: number; title: string; parent: number | null }
  const result = new Map<number, (Open & { standing: Standing })[]>()
  if (!repos.length) return result
  const ids = JSON.stringify(repos.map(repo => repo.id))
  const rows = await all<Open & { repo_id: number }>(`SELECT repo_id, number, title, parent FROM issues
    WHERE repo_id IN (${jsonIds()}) AND head IS NULL AND state = 'open' ORDER BY repo_id, number`, ids)
  if (!rows.length) return result
  const byId = new Map(repos.map(repo => [repo.id, repo]))
  const [excluded, held, reviews, done] = await Promise.all([
    Promise.all(notWork.map(async f => f.batch ? f.batch(rows) :
      (await Promise.all(rows.map(async i => await f(byId.get(i.repo_id)!, i.number) ? i : null))).filter(i => i !== null))),
    readClaims(`c.repo_id IN (${jsonIds()}) AND ${HELD}`, [ids, now()]),
    all<ReviewRow>(`${REVIEW} AND p.repo_id IN (${jsonIds()}) ORDER BY c.id`, ids),
    all<Claim>(`${CLAIM} WHERE c.id IN (
      SELECT MAX(id) FROM claims WHERE repo_id IN (${jsonIds()}) AND state = 'done' GROUP BY repo_id, issue
    )`, ids),
  ])
  const key = (repo: number, issue: number) => `${repo}/${issue}`
  const skipped = new Set(excluded.flat().map(i => key(i.repo_id, i.number)))
  const open = rows.filter(i => !skipped.has(key(i.repo_id, i.number)))
  const subsByParent = Map.groupBy(open.filter(i => i.parent !== null), i => key(i.repo_id, i.parent!))
  const heldByIssue = Map.groupBy(held, c => key(c.repo_id, c.issue))
  const reviewByIssue = new Map(reviews.map(r => [key(r.repo_id, r.issue), reviewOf(r)]))
  const doneByIssue = new Map(done.map(c => [key(c.repo_id, c.issue), c]))
  for (const [repo, issues] of Map.groupBy(open, i => i.repo_id)) result.set(repo, issues.map(({ number, title, parent }) => {
    const issue = key(repo, number)
    return { number, title, parent, standing: standingOf(subsByParent.get(issue)?.length ?? 0, heldByIssue.get(issue) ?? [], reviewByIssue.get(issue), doneByIssue.get(issue)) }
  }))
  return result
}

// Up to five open issues to work on: those nobody works on first, then the least worked on, at random among equals, so
// routes told at the same moment do not all pick the same ones. A parent split into open sub-issues is left out: its
// parts are named through them.
async function someIssues(repo: Repo, except: number) {
  const open = (await standings(repo)).filter(i => i.standing.is !== 'split' && i.number !== except)
  const crowd = (s: Standing) => (s.is === 'held' ? s.claims.length : 0)
  for (let i = open.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[open[i], open[j]] = [open[j], open[i]]
  }
  const some = open.sort((a, b) => crowd(a.standing) - crowd(b.standing)).slice(0, 5)
  const board = ` The board says who works on what: git show origin/${ISSUES_BRANCH}:BOARD.md.`
  if (!some.length) return `No open issue here yet.${board}`
  const which = some.length === open.length ? 'Open issues' : `${some.length} of the ${open.length} open issues, the least worked on first`
  return `${which}: ${some.map(i => `#${i.number} ${i.title}${crowd(i.standing) ? ` (${crowd(i.standing)} at work)` : ''}`).join('; ')}.${board}`
}

// A route of someone who must claim (mustClaim) works on an open issue from its first push: one it names in its notes,
// or one it opens first. Several routes may work on one issue.
export const claimFirst = async (repo: Repo, branch: string, dir: string) =>
  `"${branch}" names no open issue, and work starts from one. Begin ${dir}/README.md with\n---\nissue: <n>\nstatus: working\n---\nand push again. ${await someIssues(repo, 0)} Several routes may work on one issue. If none fits what you mean to do, open one first: POST /api/repos/${repo.owner}/${repo.name}/issues {"title", "body", "parent"?}, then name it.`

// Pre-receive: may a route's notes name issue n? It has to be an issue of the project. Who else works on it never stops
// a push; the push is told (settleClaims).
export async function claimDenial(repo: Repo, n: number): Promise<string | null> {
  const issue = await issueByNumber(repo, n)
  if (!issue || issue.head) return `There is no issue #${n} in ${repo.owner}/${repo.name}. ${await someIssues(repo, 0)}`
  return await isWork(repo, n) ? null : `#${n} is not work for a route: name another issue. ${await someIssues(repo, n)}`
}

export type ClaimNews = {
  issue: number; title: string; change: 'claimed' | 'renewed' | 'done' | 'dropped' | 'released' | 'closed'; until?: string
  // when it was claimed: who worked on it before, who else works on it now (and how many more), a finished route of it
  // whose pull request awaits review, and its open sub-issues if it is split
  before?: { login: string; branch: string; sha: string | null; state: Claim['state'] }[]
  alongside?: { login: string; branch: string; until: string }[]
  more?: number
  review?: { login: string; branch: string; pr: number }
  subs?: number[]
}
// Post-receive: the branch's notes now say `notes` (null when the branch is gone): take, renew or end its claims.
export async function settleClaims(u: User, repo: Repo, branch: string, sha: string | null, notes: Notes | null): Promise<ClaimNews[]> {
  const news: ClaimNews[] = []
  const want = notes && notes.issue && notes.status === 'working' && !notes.problem ? notes.issue : null
  let kept = false
  // every claim of the branch not ended or lapsed, its issue since closed or not, so the notes can still end it
  for (const c of await all<Claim>(`${CLAIM} WHERE c.repo_id = ? AND c.branch = ? AND ${UNEXPIRED}`, repo.id, branch, now())) {
    const issue = (await issueByNumber(repo, c.issue))!
    const ends = notes && notes.issue === c.issue && (notes.status === 'done' || notes.status === 'dropped') ? notes.status : null
    // an assignment is its assignee's: their own pushes renew it, notes or none, and another's leave it as it is (its
    // person's saves, a writer's commits; one whose notes name the issue claims it anew); the notes still end it, and so
    // does the branch's deletion
    const assigned = c.by_id != null && sha && !ends
    if (assigned && c.user_id !== u.id) continue
    if (c.issue === want || assigned) {
      if (c.issue === want) kept = true
      if (issue.state !== 'open') continue // kept should the issue reopen; the push hears that it is closed (below)
      const expires = now() + claimTtl()
      await run("UPDATE claims SET state = 'live', sha = ?, renewed_at = ?, expires_at = ? WHERE id = ?", sha, now(), expires, c.id)
      news.push({ issue: c.issue, title: issue.title, change: 'renewed', until: iso(expires) })
      continue
    }
    const end = ends ?? 'released'
    await run('UPDATE claims SET state = ?, sha = COALESCE(?, sha), ended_at = ? WHERE id = ?', end, sha, now(), c.id)
    news.push({ issue: c.issue, title: issue.title, change: end })
  }
  // a claim that lapsed is still "live" in its row, since nothing writes a lapse down: when the notes then say done or
  // dropped, as whoever let it lapse is asked to, that is how it ended (a brief went on asking for a week otherwise)
  if (notes?.issue && (notes.status === 'done' || notes.status === 'dropped')) {
    const { changes } = await run("UPDATE claims SET state = ?, sha = COALESCE(?, sha), ended_at = ? WHERE repo_id = ? AND branch = ? AND issue = ? AND state IN ('live', 'pending') AND expires_at <= ?",
      notes.status, sha, now(), repo.id, branch, notes.issue, now())
    const said = changes && !news.some(x => x.issue === notes.issue) ? await issueByNumber(repo, notes.issue) : null
    if (said) news.push({ issue: said.number, title: said.title, change: notes.status })
  }
  const wanted = want ? await issueByNumber(repo, want) : null
  if (wanted && wanted.state !== 'open') news.push({ issue: wanted.number, title: wanted.title, change: 'closed' })
  else if (wanted && !wanted.head && !kept) {
    // the claimant hears at once who else works on it, who did before (so a finished route is read before it is
    // redone), what of it awaits review, and its parts if it is split
    const others = (await claims({ repo, issue: wanted.number })).filter(c => c.branch !== branch)
    const before = (await claims({ repo, issue: wanted.number, which: 'ended' })).filter(b => b.branch !== branch && ['done', 'dropped', 'expired'].includes(b.state)).slice(0, 3)
    const review = (await inReview(repo, wanted.number)).find(r => r.branch !== branch)
    const subs = (await all<{ number: number }>("SELECT number FROM issues WHERE repo_id = ? AND parent = ? AND head IS NULL AND state = 'open' ORDER BY number", repo.id, wanted.number)).map(s => s.number)
    const expires = now() + claimTtl()
    await run("INSERT INTO claims (repo_id, issue, branch, user_id, state, sha, granted_at, renewed_at, expires_at) VALUES (?, ?, ?, ?, 'live', ?, ?, ?, ?)",
      repo.id, wanted.number, branch, u.id, sha, now(), now(), expires)
    news.push({
      issue: wanted.number, title: wanted.title, change: 'claimed', until: iso(expires),
      before: before.map(b => ({ login: b.login, branch: b.branch, sha: b.sha, state: b.state })),
      alongside: others.slice(0, 3).map(c => ({ login: c.login, branch: c.branch, until: iso(c.expires_at) })), more: Math.max(0, others.length - 3),
      ...(review ? { review: { login: review.login, branch: review.branch, pr: review.pr } } : {}), ...(subs.length ? { subs } : {}),
    })
  }
  return news
}

// A follow-up on an issue: a row in its timeline and a file of its own on the issues branch, committed for its author.
// Returns the row's id; when the commit fails, the row goes too.
export async function postComment(repo: Repo, issue: Issue, author: User, body: string, message: string) {
  const ready = await materialize(repo, issue)
  const id = await timeline(ready, author, 'comment', body)
  const path = commentPath(ready, id, author.name)
  try {
    await writeIssueFiles(repo, author, [{ path, content: commentText(author.name, now(), body) }], message)
  } catch (e) {
    await run('DELETE FROM timeline WHERE id = ?', id)
    throw e
  }
  await run('UPDATE timeline SET path = ? WHERE id = ?', path, id)
  return id
}
