// Sub-problems. A problem links each sub-problem as a git submodule, by convention under problems/<name>, so the
// parent declares the link in its own tree: a link on a route is a proposal, the same link on the default branch is
// adopted, and the pinned commit is the version the parent relies on. Every move of a branch re-indexes its links;
// pushes are refused when a link would make the tree a cycle or pins a commit the sub-problem does not have.
import { all, one, run, upsert } from './db.ts'
import * as g from './git.ts'
import { branchRow, canRead, combinedStatuses, combinedStatusesFor, counted, defaultBranch, event, headingOf, readable, repoById, repoByName, repoCountsFor, reposByIds, type Repo, type User } from './core.ts'

export type Link = { repo_id: number; branch: string; path: string; url: string; child_id: number | null; sha: string; adopted: number; created_at: number }
export const linksOf = async (repo: Repo, branch: string) => await all<Link>('SELECT * FROM links WHERE repo_id = ? AND branch = ? ORDER BY path', repo.id, branch)

// Where this site's repositories are addressed absolutely: the push's own origin, else PUBLIC_URL.
const siteOrigin = () => process.env.SS_URL || process.env.PUBLIC_URL || ''

// The repository here that a submodule URL names, relative to the parent's own URL (../../<owner>/<name>.git) or
// absolute on this site: { full, repo } with repo undefined when nothing here has that name; null for anything else.
export async function linkTarget(parent: Repo, url: string): Promise<{ full: string; repo: Repo | undefined } | null> {
  let path: string[]
  if (/^\.\.?\//.test(url)) {
    path = [parent.owner, `${parent.name}.git`]
    for (const part of url.split('/')) if (part === '..') path.pop(); else if (part && part !== '.') path.push(part)
  } else {
    const u = URL.parse(url)
    const site = URL.parse(siteOrigin())
    if (!u || !site || u.origin !== site.origin) return null
    path = u.pathname.split('/').filter(Boolean)
  }
  if (path.length !== 2) return null
  const [owner, name] = [path[0], path[1].replace(/\.git$/, '')]
  return { full: `${owner}/${name}`, repo: await repoByName(owner, name) }
}

// The submodules in a commit: .gitmodules gives their paths and URLs, the tree the commits they are pinned to.
export async function submodulesAt(repo: Repo, sha: string) {
  if (!(await g.exists(repo.dir, sha, '.gitmodules'))) return []
  const config = await g.git(repo.dir, ['config', '--blob', `${sha}:.gitmodules`, '--list']).catch(() => '')
  const subs = new Map<string, { path?: string; url?: string }>()
  for (const line of config.split('\n')) {
    const m = /^submodule\.(.+)\.(path|url)=(.*)$/.exec(line)
    if (m) subs.set(m[1], { ...subs.get(m[1]), [m[2]]: m[3] })
  }
  const declared = [...subs.values()].filter((s): s is { path: string; url: string } => !!s.path && !!s.url)
  const pinned = await g.gitlinks(repo.dir, sha, declared.map(s => s.path))
  return declared.filter(s => pinned.has(s.path)).map(s => ({ ...s, sha: pinned.get(s.path)! }))
}

// Why the links in a pushed commit cannot stand, if they cannot. A link to a repository here must name one that
// exists, pin a commit it has, and not lead back to this project through the sub-problems' default branches. A
// private project the pusher cannot read is not there for them, here as anywhere, so a refusal says nothing of it; a
// link to one that this project already records (its tree shows that to everyone) stands as it is.
export async function linkDenials(repo: Repo, sha: string, u: User | null | undefined) {
  const out: string[] = []
  for (const s of await submodulesAt(repo, sha)) {
    const t = await linkTarget(repo, s.url)
    if (!t) continue
    if (t.repo && !(await canRead(u, t.repo)) && await one('SELECT 1 FROM links WHERE repo_id = ? AND child_id = ? AND path = ? AND sha = ?', repo.id, t.repo.id, s.path, s.sha)) continue
    if (!t.repo || !(await canRead(u, t.repo))) {
      out.push(`${s.path} points to ${t.full}, which does not exist here. Create it (POST /api/user/repos), push its first commit, then link it.`)
      continue
    }
    if (!(await g.hasCommit(t.repo.dir, s.sha))) out.push(`${s.path} is pinned to ${s.sha.slice(0, 7)}, which ${t.full} does not have. Push that commit to ${t.full} first, then push here again.`)
    const loop = await pathBack(t.repo, repo)
    if (loop) out.push(`${s.path} links ${t.full}, which leads back here (${[...loop, `${repo.owner}/${repo.name}`].join(' → ')}); a problem cannot contain itself. Remove it (git rm ${s.path}) and push again.`)
  }
  return out
}
// The repositories from `from` down to `to` through adopted links, if `to` is below `from`.
async function pathBack(from: Repo, to: Repo): Promise<string[] | null> {
  const seen = new Set([from.id])
  const queue: { id: number; path: string[] }[] = [{ id: from.id, path: [`${from.owner}/${from.name}`] }]
  for (let i = 0; i < queue.length; i++) {
    for (const l of await all<{ child_id: number }>('SELECT DISTINCT child_id FROM links WHERE repo_id = ? AND adopted = 1 AND child_id IS NOT NULL', queue[i].id)) {
      if (l.child_id === to.id) return queue[i].path
      if (seen.has(l.child_id)) continue
      seen.add(l.child_id)
      const r = await repoById(l.child_id)
      if (r) queue.push({ id: r.id, path: [...queue[i].path, `${r.owner}/${r.name}`] })
    }
  }
  return null
}

// After a branch moved to sha: record its links, and an event for each that is news. A new branch starts from what
// it grew from, and on a route a link the project already adopted is no news. Returns the news, for the push to
// confirm. Nobody is notified: the sub-problem's people see where it is linked in its parents (parentsOf).
export async function indexLinks(repo: Repo, u: User | null, branch: string, sha: string, fresh = false) {
  const head = await defaultBranch(repo)
  const adopted = branch === head
  const before = await linksOf(repo, branch)
  const origin = fresh ? (await branchRow(repo, branch))?.origin : null
  const known = new Set([...(await before), ...(origin ? await linksOf(repo, origin) : []), ...(adopted ? [] : await linksOf(repo, head))].map(l => `${l.path}\n${l.child_id}`))
  const now = Date.now()
  const after = new Set<string>()
  const news: { branch: string; path: string; child: string; adopted: boolean }[] = []
  await run('DELETE FROM links WHERE repo_id = ? AND branch = ?', repo.id, branch)
  for (const s of await submodulesAt(repo, sha)) {
    const child = (await linkTarget(repo, s.url))?.repo
    await run(upsert('links', 'repo_id, branch, path, url, child_id, sha, adopted, created_at', '?, ?, ?, ?, ?, ?, ?, ?', 'repo_id, branch, path', 'url = EXCLUDED.url, child_id = EXCLUDED.child_id, sha = EXCLUDED.sha, adopted = EXCLUDED.adopted, created_at = EXCLUDED.created_at'), repo.id, branch, s.path, s.url, child?.id, s.sha, adopted, now)
    if (!child) continue
    after.add(`${s.path}\n${child.id}`)
    if (known.has(`${s.path}\n${child.id}`)) continue
    await event(repo, u, 'linked', { branch, path: s.path, child: `${child.owner}/${child.name}`, sha: s.sha, adopted })
    news.push({ branch, path: s.path, child: `${child.owner}/${child.name}`, adopted })
  }
  for (const l of (await before)) {
    const child = l.child_id ? await repoById(l.child_id) : undefined
    if (child && !after.has(`${l.path}\n${child.id}`)) await event(repo, u, 'unlinked', { branch, path: l.path, child: `${child.owner}/${child.name}`, adopted })
  }
  return news
}
export const dropLinks = async (repo: Repo, branch: string) => await run('DELETE FROM links WHERE repo_id = ? AND branch = ?', repo.id, branch)

// A new passing check on a sub-problem's default branch is recorded one level up, as an event in each parent
// project that links it (the parent's tree shows it too). Nothing else inside a sub-problem travels up.
export async function passedUp(repo: Repo, u: User, sha: string, context: string) {
  const rows = await all<{ repo_id: number; branch: string }>('SELECT DISTINCT repo_id, branch FROM links WHERE child_id = ? ORDER BY repo_id, branch', repo.id)
  for (const id of new Set(rows.map(r => r.repo_id))) {
    const parent = await repoById(id)
    // what a private sub-problem checked stays in it: a parent open to more people is told nothing
    if (!parent || (repo.private && !parent.private)) continue
    const branches = rows.filter(r => r.repo_id === id).map(r => r.branch)
    await event(parent, u, 'problem_check', { child: `${repo.owner}/${repo.name}`, sha, context, branches })
  }
}

type Viewer = User | null | undefined
// The projects whose branches link this one, adopted links first: those `viewer` can read. A project someone cannot
// read is not there for them, above a problem as anywhere else.
export async function parentsOf(repo: Repo, viewer: Viewer) {
  const [reads, p] = await readable(viewer)
  return await all<Link & { owner: string; name: string }>(`SELECT l.*, u.name AS owner, r.name FROM links l JOIN repos r ON r.id = l.repo_id JOIN users u ON u.id = r.owner_id
    WHERE l.child_id = ? AND ${reads} ORDER BY l.adopted DESC, u.name, r.name, l.branch`, repo.id, ...p)
}

// The problems above this one, nearest first: at each level the first project `viewer` can read whose default branch
// adopted it.
export async function ancestors(repo: Repo, viewer: Viewer) {
  const out: Repo[] = []
  const seen = new Set([repo.id])
  for (let r = repo; out.length < 8;) {
    const up = (await parentsOf(r, viewer)).find(l => l.adopted && !seen.has(l.repo_id))
    const p = up && await repoById(up.repo_id)
    if (!p) break
    seen.add(p.id)
    out.push(p)
    r = p
  }
  return out
}

export type SubProblem = {
  path: string; url: string; repo: Repo | null; pinned: string; latest: string | null; ahead: number
  status: { pinned: string | null; latest: string | null }; title: string; counts: { issues: number; pulls: number; branches: number } | null
  children: SubProblem[] | null; more: number
}
// The sub-problems linked on a branch (by default the default branch), down to `depth` levels of adopted links.
// Each level lists at most 50 and the whole answer at most 200; deeper means asking about a child.
// A problem's title: the first heading of its README.md at that commit.
export const titleAt = (r: Repo, sha: string) => g.once(`title\n${r.dir}\n${sha}`, async () =>
  headingOf((await g.text(r.dir, sha, 'README.md', 200_000)) ?? '')?.text ?? null)

// Read on every session by every agent under a problem, so in the steady state it runs no git: each child's default
// branch and tip come from the database (kept on every move), and titles and counts are worked out once per commit.
// A sub-problem `viewer` cannot read is a link and nothing more: its path, address and pinned commit, which the
// parent's own tree says, and nothing of what is inside it (as a link to a repository that is not on this site).
export async function problemTree(repo: Repo, viewer: Viewer, o: { branch?: string; depth?: number } = {}) {
  const depth = Math.min(Math.max(o.depth ?? 1, 1), 3)
  let budget = 200
  const level = async (r: Repo, branch: string, d: number, above: Set<number>): Promise<{ list: SubProblem[]; more: number }> => {
    const rows = await linksOf(r, branch)
    const candidates = rows.slice(0, Math.min(50, Math.max(0, budget)))
    const children = await reposByIds(candidates.flatMap(l => l.child_id ? [l.child_id] : []), { viewer })
    const commits = candidates.flatMap(l => {
      const child = l.child_id ? children.get(l.child_id) : undefined
      return child ? [l.sha, child.head_sha].filter((sha): sha is string => !!sha).map(sha => ({ repo_id: child.id, sha })) : []
    })
    const [counts, statuses] = await Promise.all([repoCountsFor([...children.keys()]), combinedStatusesFor(commits)])
    const list: SubProblem[] = []
    for (const l of candidates) {
      if (budget-- <= 0) break
      const child = l.child_id ? children.get(l.child_id) ?? null : null
      const latest = child ? (child.head_sha ?? (await g.resolve(child.dir, 'HEAD'))) : null
      const status = child ? statuses.get(child.id) : undefined
      const latestStatus = child && latest && !child.head_sha && latest !== l.sha
        ? (await combinedStatuses(child, [latest])).get(latest) : latest ? status?.get(latest) : undefined
      const below = child && d < depth && !above.has(child.id) ? await level(child, await defaultBranch(child), d + 1, new Set([...above, child.id])) : null
      list.push({
        path: l.path, url: l.url, repo: child, pinned: l.sha, latest, ahead: child && latest && latest !== l.sha ? (await counted(child.dir, l.sha, latest)).ahead : 0,
        status: { pinned: status?.get(l.sha) ?? null, latest: latestStatus ?? null },
        title: (child && latest ? await titleAt(child, latest) : null) ?? (child?.name ?? l.path), counts: child ? counts.get(child.id) ?? null : null,
        children: below?.list ?? null, more: below?.more ?? 0,
      })
    }
    return { list, more: rows.length - list.length }
  }
  const branch = o.branch || (await defaultBranch(repo))
  return { branch, ...(await level(repo, branch, 1, new Set([repo.id]))) }
}
