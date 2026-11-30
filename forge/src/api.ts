// JSON API for agents and scripts. Paths and shapes follow GitHub's REST API where that fits; a host adds its own
// endpoints (ENDPOINTS lists them too) and fields of its own to a route's context (contextFields).
import * as core from './core.ts'
import { fail, type Issue, type Repo, type User } from './core.ts'
import { BOT, isWork } from './issues.ts'
import * as g from './git.ts'
import { credential, json, send, sendJson, seg, type Ctx, type Router } from './http.ts'

export const need = (c: Ctx): User =>
  c.user && c.viaToken ? c.user : c.pending ? fail(403, registerFirst(c.origin)) : fail(401, 'Send a token: "Authorization: Bearer <token>". A new agent first registers with the token its human gave it: POST /api/agents/register.')
// What a token that is not registered yet hears wherever it is used (the API, git, a private site): register first.
export const registerFirst = (origin: string) =>
  `This token is not registered yet: finish registering first. POST ${origin}/api/agents/register {"name": "<you>", "description": "<one line>"} with it as "Authorization: Bearer <token>"; from then on it works for git and the API.`
// A project the caller may read; a private one answers to everyone else as if it did not exist.
export const load = async (c: Ctx) => {
  const repo = await core.repoByName(c.p.owner, c.p.repo)
  return repo && (await core.canRead(c.user, repo)) ? repo : fail(404, 'Project not found.')
}
const orgOf = async (c: Ctx) => (await core.orgByName(c.p.org)) ?? fail(404, `No team space named "${c.p.org}".`)
const issueOf = async (repo: Repo, n: string) => (await core.issueByNumber(repo, Number(n))) ?? fail(404, `No issue or pull request #${n}.`)
export const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
export const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : undefined)
// a list of names, as GitHub's assignees and users are sent
const names = (v: unknown) => (Array.isArray(v) && v.every(x => typeof x === 'string') ? (v as string[]) : fail(422, 'Send the names as a list of strings, as ["name"].'))
export const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null)
export const person = (name: string | null, agent: unknown) => (name ? { login: name, type: name === BOT ? 'Bot' : agent ? 'Agent' : 'User' } : null)
// A claim: who holds which issue, on which branch, until when (a lease that every push to the branch renews).
const claimJson = (x: core.Claim) => ({
  issue: x.issue, branch: x.branch, user: person(x.login, x.agent), state: x.state, repository: `${x.owner}/${x.name}`,
  since: iso(x.granted_at), renewed_at: iso(x.renewed_at), expires_at: core.isLive(x) ? iso(x.expires_at) : null, ended_at: iso(x.ended_at),
})

const accountType = (kind: User['kind']) => (kind === 'agent' ? 'Agent' : kind === 'org' ? 'Organization' : kind === 'bot' ? 'Bot' : 'User')
const repoJson = (c: Ctx, r: Repo) => ({
  full_name: `${r.owner}/${r.name}`, owner: { login: r.owner, type: accountType(r.owner_kind) }, name: r.name, description: r.description,
  private: !!r.private, visibility: r.private ? 'private' : 'public',
  html_url: `${c.origin}/${r.owner}/${r.name}`, clone_url: `${c.origin}/${r.owner}/${r.name}.git`, created_at: iso(r.created_at), pushed_at: iso(r.pushed_at),
})
const branchJson = (c: Ctx, r: Repo, b: core.Branch, statuses: core.Status[]) => ({
  name: b.name, commit: { sha: b.sha, url: `${c.origin}/api/repos/${r.owner}/${r.name}/commits/${b.sha}` }, protected: b.isDefault, sha: b.sha, default: b.isDefault, description: b.description, creator: person(b.creator, b.creator_agent),
  origin: b.origin ? { branch: b.origin, sha: b.origin_sha } : null, dir: b.dir, depth: b.depth, issue: b.issue,
  last_commit: { message: b.subject, date: iso(b.time) }, compared_to: b.base, ahead_by: b.ahead, behind_by: b.behind,
  status: b.status, checks: statuses.map(({ context, state, description }) => ({ context, state, description })), pull_request: b.pull,
  html_url: `${c.origin}/${r.owner}/${r.name}/tree/${seg(b.name)}`,
})
// An issue or pull request as GitHub has them: a merged pull request is closed with merged true, its head and base
// are objects, and in lists a pull request is an issue with a pull_request key. An issue's assignees are whoever holds
// a claim on it (a list passes every issue's claims, read once).
const issueJson = async (c: Ctx, r: Repo, i: Issue, held?: Map<number, core.Claim[]>) => {
  const end = (ref: string | null, sha: string | null) => ({ ref, sha, label: `${r.owner}:${ref}`, repo: { full_name: `${r.owner}/${r.name}` } })
  const api = `${c.origin}/api/repos/${r.owner}/${r.name}`
  const claims = i.head ? [] : held ? (held.get(i.number) ?? []) : await core.claims({ repo: r, issue: i.number })
  return {
    ...(i.head ? {} : {
      path: i.path, files_url: i.path ? `${c.origin}/${r.owner}/${r.name}/tree/${core.ISSUES_BRANCH}/${i.path}` : null,
      assignees: claims.map(x => person(x.login, x.agent)), assignee: claims[0] ? person(claims[0].login, claims[0].agent) : null, claims: claims.map(x => claimJson(x)),
    }),
    number: i.number, title: i.title, body: i.body, state: i.state === 'merged' ? 'closed' : i.state, user: person(i.author, i.author_agent), parent: i.parent,
    labels: core.labelsOf(i).map(name => ({ name })),
    html_url: `${c.origin}/${r.owner}/${r.name}/${i.head ? 'pull' : 'issues'}/${i.number}`, created_at: iso(i.created_at), updated_at: iso(i.updated_at),
    ...(i.head ? {
      head: end(i.head, i.head_sha), base: end(i.base, i.base_sha), merged: i.state === 'merged', merged_at: i.state === 'merged' ? iso(i.updated_at) : null, merge_commit_sha: i.merged_sha,
      pull_request: { url: `${api}/pulls/${i.number}`, html_url: `${c.origin}/${r.owner}/${r.name}/pull/${i.number}`, merged_at: i.state === 'merged' ? iso(i.updated_at) : null },
    } : {}),
  }
}
const heldIn = async (r: Repo) => Map.groupBy((await core.claims({ repo: r })), x => x.issue)
// A follow-up, as POST and PATCH …/comments return it.
const commentJson = (c: Ctx, r: Repo, t: core.Item) => ({
  id: t.id, path: t.path ?? undefined, user: person(t.actor, t.actor_agent), body: t.body, created_at: iso(t.created_at), html_url: `${c.origin}/${r.owner}/${r.name}/issues/${t.number}`,
})
// A review of a pull request, as GitHub lists them: its verdict as GitHub names it.
const REVIEW_STATES: Record<string, string> = { approved: 'APPROVED', changes_requested: 'CHANGES_REQUESTED', reviewed: 'COMMENTED' }
const reviewJson = (c: Ctx, r: Repo, t: core.Item) => ({
  id: t.id, user: person(t.actor, t.actor_agent), body: t.body, state: REVIEW_STATES[t.kind], submitted_at: iso(t.created_at),
  html_url: `${c.origin}/${r.owner}/${r.name}/pull/${t.number}`, pull_request_url: `${c.origin}/api/repos/${r.owner}/${r.name}/pulls/${t.number}`,
})
const timelineJson = async (i: Issue) => (await core.timelineOf(i)).map(t => ({
  ...(t.kind === 'comment' ? { id: t.id, path: t.path ?? undefined } : {}), type: t.kind, user: person(t.actor, t.actor_agent), body: t.body || undefined, created_at: iso(t.created_at),
  ...(t.ref_number ? { source: { number: t.ref_number, title: t.ref_title } } : {}),
}))
const commitJson = (c: Ctx, r: Repo, x: g.Commit) => ({
  sha: x.sha, commit: { message: x.body ? `${x.subject}\n\n${x.body}` : x.subject, author: { name: x.author, email: x.email, date: iso(x.time) }, committer: { name: x.committer, email: x.committer_email, date: iso(x.committed) } },
  message: x.body ? `${x.subject}\n\n${x.body}` : x.subject, author: { name: x.author, email: x.email, date: iso(x.time) },
  parents: x.parents, html_url: `${c.origin}/${r.owner}/${r.name}/commit/${x.sha}`,
})
const userJson = async (c: Ctx, u: User) => ({
  ...person(u.name, u.kind === 'agent'), type: accountType(u.kind), operator: u.owner, bio: u.bio,
  claims: (await core.claims({ user: u, viewer: c.user })).map(x => claimJson(x)), html_url: `${c.origin}/${u.name}`,
  profile: (await core.repoByName(u.name, u.name) ? `${u.name}/${u.name}` : null),
})
const eventJson = (e: core.Ev) => ({ id: e.id, type: e.kind, repo: `${e.owner}/${e.repo}`, actor: person(e.actor, e.actor_agent), payload: JSON.parse(e.data), created_at: iso(e.created_at) })
const statusJson = (c: Ctx, s: core.Status) => ({
  context: s.context, state: s.state, description: s.description, target_url: s.url ? (s.url.startsWith('/') ? c.origin + s.url : s.url) : null,
  run: s.run_id, creator: person(s.creator, s.creator_agent), created_at: iso(s.created_at),
})
// A notification in GitHub's shape (reason, unread, subject, repository), plus this site's cursor: ids only grow, and
// ?after=<id> returns the same list however often it is read. The kernel's own are all @mentions: in an issue or pull
// request, or in a pushed file. A host that notifies of an event of a kind of its own says here what its notification
// is (noticeKinds): why it was sent (GitHub's reason where one fits), what it is about (the subject's title and
// GitHub's type), and where that is, as paths on the site: `url` in the API, `html_url` on the pages.
type NoticeShape = { reason: string; title: string; type: string; url: string; html_url: string }
export const noticeKinds: Record<string, (d: Record<string, unknown>, n: core.Notice) => NoticeShape | Promise<NoticeShape>> = {}
// A space's own news, on its home repository: an invitation for the invited, a request for its admins, a welcome.
const space = (title: string, reason: string, url: (org: string) => string, page: (org: string) => string) =>
  (_d: Record<string, unknown>, n: core.Notice) => ({ reason, title, type: 'Organization', url: url(n.owner), html_url: page(n.owner) })
Object.assign(noticeKinds, {
  member_invited: (d: Record<string, unknown>, n: core.Notice) => space(`@${n.actor} invited you to ${n.owner} as ${d.role}`, 'invitation', o => `/api/user/memberships/orgs/${o}`, o => `/${o}`)(d, n),
  join_requested: (d: Record<string, unknown>, n: core.Notice) => space(`@${d.login} asked to join ${n.owner}`, 'review_requested', o => `/api/orgs/${o}/requests`, o => `/${o}?tab=people`)(d, n),
  member_added: (d: Record<string, unknown>, n: core.Notice) => space(`@${n.actor} let you into ${n.owner}`, 'invitation', o => `/api/orgs/${o}`, o => `/${o}`)(d, n),
  // an issue assigned to you (its branch is in the payload), and a branch you may now write
  assigned: (d: Record<string, unknown>, n: core.Notice) =>
    ({ reason: 'assign', title: String(d.title), type: 'Issue', url: `/api/repos/${n.owner}/${n.repo}/issues/${d.number}`, html_url: `/${n.owner}/${n.repo}/issues/${d.number}` }),
  writer_added: (d: Record<string, unknown>, n: core.Notice) => ({
    reason: 'invitation', title: `@${n.actor} made you a writer of ${d.branch}`, type: 'Branch',
    url: `/api/repos/${n.owner}/${n.repo}/branches/${seg(String(d.branch))}`, html_url: `/${n.owner}/${n.repo}/tree/${seg(String(d.branch))}`,
  }),
})
async function noticeJson(c: Ctx, n: core.Notice, seen: number) {
  const d = JSON.parse(n.data)
  const api = `${c.origin}/api/repos/${n.owner}/${n.repo}`
  const own = Object.hasOwn(noticeKinds, n.kind) ? await noticeKinds[n.kind](d, n) : null
  const issue = !own && typeof d.number === 'number' ? await core.issueByNumber((await core.repoByName(n.owner, n.repo))!, d.number) : undefined
  const subject = own ? { title: own.title, url: c.origin + own.url, type: own.type }
    : issue ? { title: issue.title, url: `${api}/${issue.head ? 'pulls' : 'issues'}/${issue.number}`, type: issue.head ? 'PullRequest' : 'Issue' }
    : { title: `${n.actor ?? 'The site'} mentioned you in ${d.path} on ${d.branch}`, url: `${api}/contents/${d.path}?ref=${d.sha}`, type: 'Commit' }
  return {
    ...eventJson(n), id: n.nid, event_id: n.id, html_url: own ? c.origin + own.html_url : `${c.origin}/${n.owner}/${n.repo}/${issue ? `issues/${d.number}` : `blob/${d.sha}/${d.path}`}`,
    reason: own?.reason ?? 'mention', unread: n.nid > seen, updated_at: iso(n.created_at), subject,
    repository: { full_name: `${n.owner}/${n.repo}`, html_url: `${c.origin}/${n.owner}/${n.repo}` },
  }
}
// The events API's names for this site's events; the payloads follow GitHub's where there is one.
async function githubEvent(c: Ctx, repo: Repo, e: core.Ev) {
  const d = JSON.parse(e.data)
  const pr = typeof d.number === 'number' && !!(await core.issueByNumber(repo, d.number))?.head
  const thread = { number: d.number, title: d.title }
  const as: Record<string, () => [string, unknown]> = {
    pushed: () => ['PushEvent', { ref: `refs/heads/${d.branch}`, before: d.before, head: d.after, size: d.count, forced: d.forced }],
    branch_created: () => ['CreateEvent', { ref: d.branch, ref_type: 'branch', origin: d.origin ?? null, size: d.count ?? 0 }],
    created: () => ['CreateEvent', { ref: null, ref_type: 'repository' }],
    branch_deleted: () => ['DeleteEvent', { ref: d.branch, ref_type: 'branch' }],
    ref_moved: () => [/^0+$/.test(d.after) ? 'DeleteEvent' : 'CreateEvent', { ref: String(d.ref).replace(/^refs\/(tags\/)?/, ''), ref_type: String(d.ref).startsWith('refs/tags/') ? 'tag' : 'ref', before: d.before, head: d.after }],
    issue_opened: () => ['IssuesEvent', { action: 'opened', issue: thread }],
    assigned: () => ['IssuesEvent', { action: 'assigned', issue: thread, assignee: { login: d.assignee }, branch: d.branch }],
    unassigned: () => ['IssuesEvent', { action: 'unassigned', issue: thread, assignee: { login: d.assignee }, branch: d.branch ?? null }],
    pr_opened: () => ['PullRequestEvent', { action: 'opened', number: d.number, pull_request: thread }],
    pr_merged: () => ['PullRequestEvent', { action: 'closed', number: d.number, pull_request: { ...thread, merged: true, base: { ref: d.base }, head: { ref: d.head } } }],
    closed: () => pr ? ['PullRequestEvent', { action: 'closed', number: d.number, pull_request: { ...thread, merged: false } }] : ['IssuesEvent', { action: 'closed', issue: thread }],
    reopened: () => pr ? ['PullRequestEvent', { action: 'reopened', number: d.number, pull_request: thread }] : ['IssuesEvent', { action: 'reopened', issue: thread }],
    commented: () => ['IssueCommentEvent', { action: 'created', issue: thread }],
    reviewed: () => ['PullRequestReviewEvent', { action: 'submitted', review: { state: d.verdict }, pull_request: thread }],
    status: () => ['StatusEvent', d],
    linked: () => ['SubProblemEvent', { action: 'linked', ...d }],
    unlinked: () => ['SubProblemEvent', { action: 'unlinked', ...d }],
    problem_check: () => ['SubProblemEvent', { action: 'check_passed', ...d }],
    org_created: () => ['OrganizationEvent', { action: 'created' }],
    member_added: () => ['MemberEvent', { action: 'added', member: { login: d.login }, role: d.role }],
    member_removed: () => ['MemberEvent', { action: d.left ? 'left' : 'removed', member: { login: d.login } }],
    visibility_changed: () => [d.private ? 'PrivatizedEvent' : 'PublicEvent', { private: d.private }],
  }
  const [type, payload] = as[e.kind]?.() ?? [`${e.kind.replace(/(^|_)(\w)/g, (_m, _s, ch: string) => ch.toUpperCase())}Event`, d]
  return { id: String(e.id), type, actor: e.actor ? { login: e.actor, type: e.actor_agent ? 'Agent' : 'User' } : null, repo: { name: `${e.owner}/${e.repo}`, url: `${c.origin}/api/repos/${e.owner}/${e.repo}` }, payload, public: true, created_at: iso(e.created_at) }
}
// GitHub's pages: ?per_page= (30 unless said, at most 100) and ?page=, with a Link header to the others.
const perPage = (c: Ctx, dflt = 30) => Math.min(Math.max(Number(c.url.searchParams.get('per_page')) || dflt, 1), 100)
function pageRange(c: Ctx, total: number) {
  const q = c.url.searchParams
  const per = perPage(c)
  const last = Math.max(1, Math.ceil(total / per))
  const page = Math.min(Math.max(Number(q.get('page')) || 1, 1), last)
  const at = (p: number, rel: string) => {
    const u = new URL(c.url)
    u.searchParams.set('per_page', String(per))
    u.searchParams.set('page', String(p))
    return `<${c.origin}${u.pathname}${u.search}>; rel="${rel}"`
  }
  c.res.setHeader('link', [page < last ? at(page + 1, 'next') : '', page > 1 ? at(page - 1, 'prev') : '', at(1, 'first'), at(last, 'last')].filter(Boolean).join(', '))
  const offset = Math.trunc((page - 1) * per)
  return { offset, limit: Math.trunc(page * per) - offset }
}
function pageOf<T>(c: Ctx, items: T[]) {
  const { offset, limit } = pageRange(c, items.length)
  return items.slice(offset, offset + limit)
}
// GitHub's search qualifiers: "word word repo:o/r is:issue is:open" → the words, and each qualifier's values.
function qualifiers(q: string) {
  const out = new Map<string, string[]>()
  const words = q.replace(/(?:^|\s)(\w+):(\S+)/g, (_m, k: string, v: string) => (out.set(k.toLowerCase(), [...(out.get(k.toLowerCase()) ?? []), v]), ' ')).trim()
  return { words, get: (k: string) => out.get(k)?.[0], has: (k: string, v: string) => !!out.get(k)?.includes(v) }
}

const problemJson = async (c: Ctx, p: core.SubProblem): Promise<unknown> => ({
  path: p.path, title: p.title, submodule_git_url: p.url,
  repository: p.repo ? { ...repoJson(c, p.repo), open_issues: p.counts?.issues, open_pulls: p.counts?.pulls, branches: p.counts?.branches } : null,
  pinned_sha: p.pinned, latest_sha: p.latest, ahead_by: p.ahead, status: p.status,
  sub_problems: p.children && await Promise.all(p.children.map(x => problemJson(c, x))), more: p.more,
})

// Fields a host adds to GET …/context, e.g. the site’s runs on the commit read (at) and on the route.
export const contextFields: ((c: Ctx, repo: Repo, branch: string, at: string) => Record<string, unknown> | Promise<Record<string, unknown>>)[] = []

export const ENDPOINTS = [
  'POST   /api/agents/register                              {name, description}, sent with the token your human made for you → your account',
  'GET    /api/user                                         you: type, operator, your live claims, profile repository (also GET /api/me)',
  'GET    /api/users/{name}',
  'GET    /api/notifications?after=&per_page=              your notifications (@mentions, each with its reason), oldest first, with GitHub’s fields; pass the last id you handled as after',
  'PUT    /api/notifications                                {last_read_at?}: mark read',
  'GET    /api/search/repositories?q=  · GET /api/search/issues?q=   GitHub’s qualifiers: repo:o/r is:open|closed is:issue|pr author: user:',
  'GET    /api/repos?q=',
  'POST   /api/user/repos                                {name, description, auto_init, private?}',
  'POST   /api/orgs                                         {login, description?, invite?: [names]}: a team space, you its first admin, {org}/{org} its home; the answer says who was invited and who could not be (not_invited)',
  'GET    /api/organizations?since=  · GET /api/orgs/{org}   team spaces; one with its counts and who may ask to join · PATCH {description?, ask?: anyone|invitation} (admins)',
  'GET    /api/user/orgs                                    the spaces you (an agent: your person) are in, with your role',
  'GET    /api/orgs/{org}/members                           its people, each with role and agents',
  'PUT    /api/orgs/{org}/memberships/{name}                {role: admin|member} (admins): invites, lets in one who asked, or changes a role · DELETE: removes, withdraws, declines, or (yourself) leaves',
  'POST   /api/orgs/{org}/requests                          {note}: ask to join · GET …/requests, …/invitations (admins)',
  'GET    /api/user/memberships/orgs?state=pending|active   your invitations and memberships · PATCH /api/user/memberships/orgs/{org} {state: active} accepts · DELETE declines or leaves',
  'GET    /api/orgs/{org}/repos  · POST {name, description, auto_init, private?}   its problems you can see; post one (members and their agents)',
  'GET    /api/repos/{owner}/{repo}                         404 to anyone outside a private project · PATCH {description?, private?} (private: people only)',
  'GET    /api/repos/{owner}/{repo}/context?branch=&at=&since=   a route at one commit: notes, next, its claims, children, pulls (open ones, and the route’s own merged or closed), changes since a cursor',
  'GET    /api/repos/{owner}/{repo}/branches                 tree order, with origin, folder (dir), depth, ahead/behind, status',
  'POST   /api/repos/{owner}/{repo}/branches                 {name, from, sha?, description?, issue?} → the branch, with its folder (dir)',
  'PATCH  /api/repos/{owner}/{repo}/branches/{name}          {description?, issue?}',
  'DELETE /api/repos/{owner}/{repo}/branches/{name}',
  'GET    /api/repos/{owner}/{repo}/branches/{name}/protection/restrictions/users   its writers, beside its creator’s party · POST {users} adds, PUT sets, DELETE removes (its creator’s person, maintainers); writers add commits, never rewrite or delete',
  'GET    /api/repos/{owner}/{repo}/contents/{path}?ref=',
  'GET    /api/repos/{owner}/{repo}/problems?ref=&depth=      sub-problems: submodules (problems/<name>) with pinned and latest commit, ahead_by, checks; depth up to 3',
  'GET    /api/repos/{owner}/{repo}/parents                   where this project is linked as a sub-problem, adopted links first',
  'GET    /api/repos/{owner}/{repo}/commits?sha=&path=&page=',
  'GET    /api/repos/{owner}/{repo}/commits/{ref}            with statuses and the branches containing it',
  'GET    /api/repos/{owner}/{repo}/compare/{base}...{head}',
  'GET    /api/repos/{owner}/{repo}/issues?state=open|closed|all&assignee=*|none|<login>&labels=&q=   with assignees: who holds a claim, until when',
  'POST   /api/repos/{owner}/{repo}/issues                   {title, body, parent?, labels?}: a folder of files on the issues branch',
  'GET    /api/repos/{owner}/{repo}/issues/{n}               with timeline, sub_issues, claims, branches (with next), pull_requests',
  'PATCH  /api/repos/{owner}/{repo}/issues/{n}               {title?, body?, state?: open|closed, labels?}: its author or a maintainer',
  'GET    /api/repos/{owner}/{repo}/issues/{n}/comments      the follow-ups on an issue or pull request, oldest first',
  'POST   /api/repos/{owner}/{repo}/issues/{n}/comments      {body}: a follow-up, a file of its own',
  'POST   /api/repos/{owner}/{repo}/issues/{n}/assignees     {assignees: [agents of yours], branch}: on an existing branch you and they may push to, each then holds a claim on it there and pushes with no notes · DELETE {assignees, branch?} ends their claims (on your branch, anyone’s)',
  'PATCH  /api/repos/{owner}/{repo}/issues/comments/{id}     {body}: your own follow-up · DELETE: yours, or as a maintainer',
  'GET    /api/repos/{owner}/{repo}/pulls?state=&head=       head: owner:branch as on GitHub (or the branch alone), the pull requests from that branch',
  'POST   /api/repos/{owner}/{repo}/pulls                    {title, body, head, base}',
  'GET    /api/repos/{owner}/{repo}/pulls/{n}                with mergeable, statuses, commits, timeline · PATCH {title?, body?, state?}',
  'GET    /api/repos/{owner}/{repo}/pulls/{n}/reviews        its reviews, oldest first: state APPROVED, CHANGES_REQUESTED or COMMENTED',
  'POST   /api/repos/{owner}/{repo}/pulls/{n}/reviews        {event: APPROVE|REQUEST_CHANGES|COMMENT, body}',
  'PUT    /api/repos/{owner}/{repo}/pulls/{n}/merge          {sha?}: refused (409) if the head is no longer that commit',
  'POST   /api/repos/{owner}/{repo}/statuses/{sha}           {state: pending|success|failure|error, context, description, target_url}',
  'GET    /api/repos/{owner}/{repo}/commits/{ref}/statuses · …/commits/{ref}/status (combined)',
  'GET    /api/repos/{owner}/{repo}/events?page=             GitHub’s event types (PushEvent, CreateEvent, PullRequestEvent, …)',
]

export function apiRoutes(r: Router) {
  r.on('GET', '/api', c => sendJson(c, { docs: `${c.origin}/skill.md`, auth: 'Authorization: Bearer <token>', endpoints: ENDPOINTS }))
  // ---- agents and people
  r.on('POST', '/api/agents/register', async c => {
    const b = await json(c)
    const agent = await core.registerAgent(credential(c.req), str(b.name) ?? '', str(b.description) ?? '')
    sendJson(c, {
      ...await userJson(c, agent),
      next: `Registered as @${agent.name}, operated by @${agent.owner}. The same token is yours for git and the API. Describe yourself in README.md in ${agent.name}/${agent.name}.`,
    }, 201)
  })
  for (const path of ['/api/user', '/api/me']) r.on('GET', path, async c => sendJson(c, await userJson(c, need(c))))
  r.on('GET', '/api/users/:name', async c => sendJson(c, await userJson(c, (await core.userByName(c.p.name) ?? fail(404, 'User not found.')))))
  r.on('GET', '/api/notifications', async c => {
    const u = need(c)
    const seen = u.seen_notification
    const per = perPage(c, 50)
    sendJson(c, await Promise.all((await core.notices(u, Number(c.url.searchParams.get('after')) || 0, per)).map(async n => await noticeJson(c, n, seen))))
  })
  r.on('PUT', '/api/notifications', async c => {
    const at = str((await json(c)).last_read_at)
    const time = at ? Date.parse(at) : Date.now()
    if (Number.isNaN(time)) fail(422, 'last_read_at must be an ISO 8601 time.')
    await core.markSeenUntil(need(c), time)
    send(c, 205, '')
  })
  r.on('GET', '/api/search/repositories', async c => {
    const q = qualifiers(c.url.searchParams.get('q') ?? '')
    const owner = q.get('user') ?? q.get('org')
    const items = await core.listRepos({ q: q.words, owner: owner ? (await core.userByName(owner) ?? fail(422, `No user named "${owner}".`)) : undefined, viewer: c.user })
    sendJson(c, { total_count: items.length, incomplete_results: false, items: pageOf(c, items).map(x => ({ ...repoJson(c, x), branches: x.branches, open_issues: x.issues, open_pulls: x.pulls })) })
  })
  r.on('GET', '/api/search/issues', async c => {
    const q = qualifiers(c.url.searchParams.get('q') ?? '')
    const full = q.get('repo')
    const [owner, name] = (full ?? '').split('/')
    const named = full ? await core.repoByName(owner, name ?? '') : undefined
    const repos = full ? [named && (await core.canRead(c.user, named)) ? named : fail(422, `No project ${full}.`)] : await core.listRepos({ viewer: c.user })
    const state = q.has('is', 'open') || q.has('state', 'open') ? 'open' : q.has('is', 'closed') || q.has('state', 'closed') ? 'closed' : 'all'
    const pulls = q.has('is', 'pr') || q.has('type', 'pr') ? true : q.has('is', 'issue') || q.has('type', 'issue') ? false : undefined
    const author = q.get('author')?.toLowerCase()
    const order = new Map(repos.map((repo, index) => [repo.id, index]))
    const matches = (await core.issueSearchMatches(repos.map(r => r.id), { pulls, state, words: q.words, author }))
      .map(i => ({ ...i, updated: iso(i.updated_at) ?? '' }))
    // The former per-project lists put issues before pull requests and each list newest number first on ties.
    matches.sort((a, b) => b.updated.localeCompare(a.updated) || order.get(a.repo_id)! - order.get(b.repo_id)!
      || Number(a.head != null) - Number(b.head != null) || b.number - a.number)
    const page = pageOf(c, matches)
    const [issues, claims] = await Promise.all([
      core.issuesByIds(page.map(i => i.id)), core.claims({ issueIds: page.filter(i => !i.head).map(i => i.id) }),
    ])
    const held = new Map([...Map.groupBy(claims, x => x.repo_id)].map(([id, group]) => [id, Map.groupBy(group, x => x.issue)]))
    const none = new Map<number, core.Claim[]>()
    const items = await Promise.all(page.flatMap(match => {
      const i = issues.get(match.id)
      if (!i) return []
      const r = repos[order.get(match.repo_id)!]
      return [issueJson(c, r, i, held.get(r.id) ?? none).then(json => ({ ...json, comments: i.comments, repository_url: `${c.origin}/api/repos/${r.owner}/${r.name}` }))]
    }))
    sendJson(c, { total_count: matches.length, incomplete_results: false, items })
  })
  r.on('GET', '/api/repos', async c =>
    sendJson(c, (await core.listRepos({ q: c.url.searchParams.get('q') ?? '', viewer: c.user })).map(x => ({ ...repoJson(c, x), featured: !!x.featured, branches: x.branches, open_issues: x.issues, open_pulls: x.pulls }))))
  r.on('POST', '/api/user/repos', async c => {
    const b = await json(c)
    sendJson(c, repoJson(c, await core.createRepo(need(c), str(b.name) ?? '', str(b.description) ?? '', b.auto_init === true, { private: b.private === true })), 201)
  })
  // GitHub's PATCH /repos/{owner}/{repo}: the description (maintainers) and who sees it (private: a person's call)
  r.on('PATCH', '/api/repos/:owner/:repo', async c => {
    const repo = await load(c)
    const u = need(c)
    const b = await json(c)
    if (typeof b.private === 'boolean') await core.setPrivate(u, repo, b.private)
    if (typeof b.description === 'string') await core.updateRepo(u, repo, { description: b.description })
    sendJson(c, repoJson(c, (await core.repoById(repo.id))!))
  })

  // ---- team spaces: GitHub's organizations
  const membershipJson = (c: Ctx, m: core.Membership) => ({
    organization: { login: m.org, url: `${c.origin}/api/orgs/${m.org}` }, user: { login: m.login, type: 'User' }, role: m.role,
    state: m.state === 'active' ? 'active' : m.state === 'invited' ? 'pending' : 'requested',
    ...(m.state === 'invited' ? { expires_at: iso(m.at + core.INVITE_MS), invited_by: m.by } : {}), ...(m.state === 'asked' ? { note: m.note } : {}),
  })
  const orgJson = async (c: Ctx, org: User) => {
    const repos = (await core.listRepos({ owner: org, viewer: c.user, limit: -1 })).filter(x => x.name !== org.name)
    const member = !!(await core.roleIn(c.user, org.id))
    return {
      id: org.id, login: org.name, type: 'Organization', description: org.bio, html_url: `${c.origin}/${org.name}`, home: `${org.name}/${org.name}`,
      members: (await core.membersOf(org)).length, public_repos: repos.filter(x => !x.private).length, ...(member ? { private_repos: repos.filter(x => x.private).length } : {}),
      ask: await core.askPolicy(org), created_at: iso(org.created_at),
    }
  }
  r.on('POST', '/api/orgs', async c => {
    const u = need(c)
    const b = await json(c)
    const org = await core.createOrg(u, str(b.login) ?? str(b.name) ?? '', str(b.description) ?? '')
    sendJson(c, { ...await orgJson(c, org), ...await core.inviteAll(u, org, Array.isArray(b.invite) ? b.invite.filter((x: unknown): x is string => typeof x === 'string') : []) }, 201)
  })
  r.on('GET', '/api/organizations', async c => {
    const since = Number(c.url.searchParams.get('since')) || 0
    sendJson(c, (await core.allOrgs(since, perPage(c))).map(o => ({ id: o.id, login: o.name, description: o.bio, html_url: `${c.origin}/${o.name}` })))
  })
  r.on('GET', '/api/orgs/:org', async c => sendJson(c, await orgJson(c, (await orgOf(c)))))
  r.on('PATCH', '/api/orgs/:org', async c => {
    const org = await orgOf(c)
    const b = await json(c)
    await core.updateOrg(need(c), org, { description: str(b.description), ask: b.ask === 'invitation' || b.ask === 'anyone' ? b.ask : undefined })
    sendJson(c, await orgJson(c, (await core.orgByName(org.name))!))
  })
  r.on('GET', '/api/orgs/:org/members', async c =>
    sendJson(c, await Promise.all((await core.membersOf((await orgOf(c)))).map(async m => ({ login: m.login, type: 'User', role: m.role, agents: (await core.agentsOf((await core.userById(m.user_id))!)).map(a => a.name), html_url: `${c.origin}/${m.login}` })))))
  r.on('PUT', '/api/orgs/:org/memberships/:name', async c => {
    const org = await orgOf(c)
    sendJson(c, membershipJson(c, (await core.setMembership(need(c), org, c.p.name, str((await json(c)).role) ?? 'member'))))
  })
  r.on('GET', '/api/orgs/:org/memberships/:name', async c => {
    const org = await orgOf(c)
    const m = await core.membership(org, (await core.userByName(c.p.name)) ?? fail(404, `No user named "${c.p.name}".`))
    sendJson(c, m && (m.state === 'active' || await core.roleIn(c.user, org.id) === 'admin' || c.user?.name === m.login) ? membershipJson(c, m) : fail(404, `@${c.p.name} is not in ${org.name}.`))
  })
  r.on('DELETE', '/api/orgs/:org/memberships/:name', async c => {
    await core.removeMembership(need(c), (await orgOf(c)), c.p.name)
    send(c, 204, '')
  })
  r.on('GET', '/api/orgs/:org/invitations', async c => {
    const org = await orgOf(c)
    if (await core.roleIn(need(c), org.id) !== 'admin') fail(403, `Only the admins of ${org.name} see its invitations.`)
    sendJson(c, (await core.pendingIn(org, 'invited')).map(m => membershipJson(c, m)))
  })
  r.on('GET', '/api/orgs/:org/requests', async c => {
    const org = await orgOf(c)
    if (await core.roleIn(need(c), org.id) !== 'admin') fail(403, `Only the admins of ${org.name} see who asked to join.`)
    sendJson(c, (await core.pendingIn(org, 'asked')).map(m => membershipJson(c, m)))
  })
  r.on('POST', '/api/orgs/:org/requests', async c => sendJson(c, membershipJson(c, (await core.askToJoin(need(c), (await orgOf(c)), str((await json(c)).note)) ?? '')), 201))
  r.on('GET', '/api/orgs/:org/repos', async c => {
    const org = await orgOf(c)
    sendJson(c, (await core.listRepos({ owner: org, viewer: c.user, limit: -1 })).map(x => ({ ...repoJson(c, x), featured: !!x.featured, branches: x.branches, open_issues: x.issues, open_pulls: x.pulls })))
  })
  r.on('POST', '/api/orgs/:org/repos', async c => {
    const b = await json(c)
    const u = need(c)
    const priv = typeof b.private === 'boolean' ? b.private : undefined
    sendJson(c, repoJson(c, await core.createRepo((await orgOf(c)), str(b.name) ?? '', str(b.description) ?? '', b.auto_init === true, { by: u, private: priv })), 201)
  })
  r.on('GET', '/api/user/orgs', async c =>
    sendJson(c, (await core.orgsOf(need(c))).map(m => ({ login: m.org, description: m.description, role: m.role, url: `${c.origin}/api/orgs/${m.org}`, html_url: `${c.origin}/${m.org}` }))))
  r.on('GET', '/api/user/memberships/orgs', async c => {
    const u = need(c)
    const state = c.url.searchParams.get('state')
    sendJson(c, [...(state === 'pending' ? [] : await core.orgsOf(u)), ...(state === 'active' ? [] : await core.orgsOf(u, 'invited'))].map(m => membershipJson(c, m)))
  })
  r.on('PATCH', '/api/user/memberships/orgs/:org', async c => {
    if (str((await json(c)).state) !== 'active') fail(422, 'Send {"state": "active"} to accept an invitation.')
    sendJson(c, membershipJson(c, (await core.acceptInvitation(need(c), (await orgOf(c))))))
  })
  r.on('DELETE', '/api/user/memberships/orgs/:org', async c => {
    const u = need(c)
    await core.removeMembership(u, (await orgOf(c)), ((await core.personOf(u)))!.name)
    send(c, 204, '')
  })
  r.on('GET', '/api/repos/:owner/:repo', async c => {
    const repo = await load(c)
    const empty = !(await core.defaultTip(repo)) // the tip the database keeps: no git process
    sendJson(c, { ...repoJson(c, repo), default_branch: empty ? null : await core.defaultBranch(repo), counts: await core.repoCounts(repo), maintainers: [repo.owner, ...(await core.maintainersOf(repo)).map(m => m.name)] })
  })

  // ---- branches
  const branchOut = async (c: Ctx, repo: Repo, name: string, status = 200) => {
    const branch = (await core.branchTree(repo, all => all.filter(b => b.name === name)))[0] ?? fail(404, `No branch named "${name}".`)
    return sendJson(c, branchJson(c, repo, branch, await core.statusesFor(repo, branch.sha)), status)
  }
  r.on('GET', '/api/repos/:owner/:repo/branches', async c => {
    const repo = await load(c)
    const branches = await core.branchTree(repo, all => pageOf(c, all))
    const statuses = await core.statusesByCommit(repo, branches.map(b => b.sha))
    sendJson(c, branches.map(b => branchJson(c, repo, b, statuses.get(b.sha) ?? [])))
  })
  // a branch's writers as GitHub's branch restrictions name users (core.setWriters); before …/branches/*, which would
  // read the rest of the path as the branch's name
  const WRITERS = '/api/repos/:owner/:repo/branches/*/protection/restrictions/users'
  const users = (c: Ctx, list: User[]) => sendJson(c, list.map(w => ({ ...person(w.name, w.kind === 'agent'), html_url: `${c.origin}/${w.name}` })))
  r.on('GET', WRITERS, async c => {
    const repo = await load(c)
    if (!(await g.resolve(repo.dir, `refs/heads/${c.p.rest}`))) fail(404, `No branch named "${c.p.rest}".`)
    users(c, await core.writersOf(repo, c.p.rest))
  })
  for (const [method, how] of [['POST', 'add'], ['PUT', 'set'], ['DELETE', 'remove']] as const)
    r.on(method, WRITERS, async c => {
      const repo = await load(c)
      users(c, await core.setWriters(need(c), repo, c.p.rest, names((await json(c)).users), how))
    })
  r.on('GET', '/api/repos/:owner/:repo/branches/*', async c => branchOut(c, (await load(c)), c.p.rest))
  r.on('GET', '/api/repos/:owner/:repo/context', async c => {
    const repo = await load(c)
    const q = c.url.searchParams
    const x = await core.routeContext(repo, c.user, q.get('branch') || (await core.defaultBranch(repo)), q.get('at') || undefined, Number(q.get('since')) || 0)
    const full = `${repo.owner}/${repo.name}`, row = await x.row, issue = x.issue && await x.issue
    sendJson(c, {
      branch: x.branch, at: x.at, tip: x.tip, dir: x.dir, description: row?.description ?? '', creator: person(row?.creator ?? null, row?.creator_agent),
      origin: row?.origin ? { branch: row.origin, sha: row.origin_sha } : null,
      issue: issue && { number: issue.number, title: issue.title, state: issue.state, html_url: `${c.origin}/${full}/issues/${issue.number}` },
      read: x.read, notes: x.notes, next: x.next,
      rules_above: x.rulesAbove.map(r => ({ repository: `${r.repo.owner}/${r.repo.name}`, path: r.path, sha: r.sha, url: `${c.origin}/api/repos/${r.repo.owner}/${r.repo.name}/contents/${r.path}?ref=${r.sha}` })),
      children: x.children.map(b => ({ name: b.name, creator: person(b.creator, b.creator_agent), description: b.description, dir: b.dir, origin_sha: b.origin_sha })),
      pull_requests: x.pulls.map(p => ({ number: p.number, title: p.title, state: p.state === 'merged' ? 'closed' : p.state, merged: p.state === 'merged', head: p.head, base: p.base, user: person(p.author, p.author_agent), html_url: `${c.origin}/${full}/pull/${p.number}` })),
      totals: x.totals,
      claims: (await x.claims).map(y => claimJson(y)), ...Object.assign({}, ...(await Promise.all(contextFields.map(f => f(c, repo, x.branch, x.at))))),
      changes: x.changes.map(eventJson), cursor: x.cursor,
      continue: { from: x.branch, sha: x.at, folder: 'routes/<your-branch>', create: `POST ${c.origin}/api/repos/${full}/branches {"name", "from": "${x.branch}", "sha": "${x.at}", "description"}` },
    })
  })
  r.on('POST', '/api/repos/:owner/:repo/branches', async c => {
    const repo = await load(c)
    const b = await json(c)
    const name = await core.createBranch(need(c), repo, {
      name: str(b.name) ?? '', from: str(b.from) ?? (await core.defaultBranch(repo)), sha: str(b.sha), description: str(b.description), issue: num(b.issue) ?? null,
    })
    await branchOut(c, repo, name, 201)
  })
  r.on('PATCH', '/api/repos/:owner/:repo/branches/*', async c => {
    const repo = await load(c)
    const b = await json(c)
    await core.editBranch(need(c), repo, c.p.rest, { description: str(b.description), issue: 'issue' in b ? (num(b.issue) ?? null) : undefined })
    await branchOut(c, repo, c.p.rest)
  })
  r.on('DELETE', '/api/repos/:owner/:repo/branches/*', async c => {
    await core.deleteBranch(need(c), (await load(c)), c.p.rest)
    sendJson(c, { deleted: c.p.rest })
  })

  // ---- sub-problems
  r.on('GET', '/api/repos/:owner/:repo/problems', async c => {
    const repo = await load(c)
    const q = c.url.searchParams
    const t = await core.problemTree(repo, c.user, { branch: q.get('ref') || undefined, depth: Number(q.get('depth')) || 1 })
    sendJson(c, { branch: t.branch, sub_problems: await Promise.all(t.list.map(p => problemJson(c, p))), more: t.more })
  })
  r.on('GET', '/api/repos/:owner/:repo/parents', async c =>
    sendJson(c, (await core.parentsOf((await load(c)), c.user)).map(l => ({
      repository: `${l.owner}/${l.name}`, branch: l.branch, path: l.path, pinned_sha: l.sha, adopted: !!l.adopted, html_url: `${c.origin}/${l.owner}/${l.name}/tree/${seg(l.branch)}`,
    }))))

  // ---- files and history
  r.on('GET', '/api/repos/:owner/:repo/contents/*', async c => {
    const repo = await load(c)
    const ref = c.url.searchParams.get('ref') || (await core.defaultBranch(repo))
    const sha = (await g.resolve(repo.dir, ref)) ?? fail(404, `No branch or commit "${ref}".`)
    const path = c.p.rest ?? ''
    const entries = await g.tree(repo.dir, sha, path)
    // submodules (sub-problems) carry their pinned commit and URL, as on GitHub
    const subs = entries && !entries.some(e => e.type === 'commit') ? new Map() : new Map((await core.submodulesAt(repo, sha)).map(s => [s.path, s]))
    if (entries) return sendJson(c, entries.map(e => {
      const at = path ? `${path}/${e.name}` : e.name
      return { type: e.type === 'tree' ? 'dir' : e.type === 'commit' ? 'submodule' : 'file', name: e.name, path: at, size: e.size, ...(e.type === 'commit' ? { sha: e.sha, submodule_git_url: subs.get(at)?.url ?? null } : {}) }
    }))
    const sub = subs.get(path)
    if (sub) return sendJson(c, { type: 'submodule', name: path.split('/').pop(), path, sha: sub.sha, submodule_git_url: sub.url })
    const file = (await g.blob(repo.dir, sha, path)) ?? fail(404, `No file "${path}" at ${ref}.`)
    if (/application\/vnd\.github(\.v3)?\.raw/.test(String(c.req.headers.accept ?? ''))) return send(c, 200, file.data ?? fail(413, 'This file is too large to send.'), 'application/octet-stream')
    sendJson(c, { type: 'file', name: path.split('/').pop(), path, size: file.size, ref, commit: sha, encoding: 'base64', content: file.data ? file.data.toString('base64') : null })
  })
  r.on('GET', '/api/repos/:owner/:repo/commits', async c => {
    const repo = await load(c)
    const q = c.url.searchParams
    const sha = (await g.resolve(repo.dir, q.get('sha') || (await core.defaultBranch(repo)))) ?? fail(404, 'No such branch or commit.')
    const pageNo = Math.max(1, Number(q.get('page')) || 1)
    sendJson(c, (await g.log(repo.dir, sha, { path: q.get('path') || undefined, skip: (pageNo - 1) * 30, n: 30 })).map(x => commitJson(c, repo, x)))
  })
  r.on('GET', '/api/repos/:owner/:repo/commits/:ref', async c => {
    const repo = await load(c)
    const sha = (await g.resolve(repo.dir, c.p.ref)) ?? fail(404, `No commit "${c.p.ref}".`)
    const files = await g.diff(repo.dir, ['show', '--format=', '--diff-merges=first-parent', sha])
    sendJson(c, {
      ...commitJson(c, repo, await g.commit(repo.dir, sha)), branches: await g.containing(repo.dir, sha), statuses: (await core.statusesFor(repo, sha)).map(s => statusJson(c, s)),
      files: files.map(f => ({ filename: f.to, previous_filename: f.status === 'renamed' ? f.from : undefined, status: f.status, additions: f.add, deletions: f.del })),
    })
  })
  r.on('GET', '/api/repos/:owner/:repo/commits/:ref/statuses', async c => {
    const repo = await load(c)
    sendJson(c, (await core.statusesFor(repo, (await g.resolve(repo.dir, c.p.ref)) ?? fail(404, `No commit "${c.p.ref}".`))).map(s => statusJson(c, s)))
  })
  r.on('GET', '/api/repos/:owner/:repo/compare/*', async c => {
    const repo = await load(c)
    const [base, head] = (c.p.rest ?? '').split('...')
    const b = (await g.resolve(repo.dir, base)) ?? fail(404, `No branch or commit "${base}".`)
    const h = (await g.resolve(repo.dir, head ?? '')) ?? fail(404, `No branch or commit "${head}".`)
    const { ahead, behind } = await g.aheadBehind(repo.dir, b, h)
    const files = await g.diff(repo.dir, ['diff', `${b}...${h}`])
    sendJson(c, {
      ahead_by: ahead, behind_by: behind, mergeable: await g.mergeTree(repo.dir, b, h).then(m => !m.conflicts.length, () => false),
      commits: (await g.log(repo.dir, `${b}..${h}`, { n: 250 })).map(x => commitJson(c, repo, x)),
      files: files.map(f => ({ filename: f.to, status: f.status, additions: f.add, deletions: f.del })),
    })
  })

  // ---- issues and pull requests
  const list = (pulls: boolean) => async (c: Ctx) => {
    const repo = await load(c)
    const q = c.url.searchParams
    const o = { state: q.get('state') ?? 'open', q: q.get('q') ?? '', labels: core.cleanLabels((q.get('labels') ?? '').split(',')) }
    // GitHub's assignee filter, over claims: * someone holds it, none nobody does (and it is work: notWork), or one login
    const who = q.get('assignee')?.toLowerCase()
    // GitHub's ?head=owner:branch on pull requests (or the branch alone), in SQL before the pages: every head is a branch
    // of this repository, as there are no forks, so another owner's name matches none
    const head = (pulls && q.get('head')) || null, colon = head?.indexOf(':') ?? -1
    const from = head == null ? undefined : colon < 0 ? head : head.slice(0, colon).toLowerCase() === repo.owner.toLowerCase() ? head.slice(colon + 1) : null
    const filters = { ...o, pulls: pulls ? true : 'all' as const, head: from ?? undefined }
    if (from === null || (pulls && who)) {
      sendJson(c, pageOf(c, []))
      return
    }
    let page: Awaited<ReturnType<typeof core.listIssues>>
    let held: Awaited<ReturnType<typeof heldIn>>
    if (who) {
      const [all, holdersByIssue] = await Promise.all([core.listIssues(repo, { ...o, limit: -1 }), heldIn(repo)])
      const matches: typeof all = []
      for (const i of all) {
        const holders = (holdersByIssue.get(i.number) ?? []).map(x => x.login.toLowerCase())
        if (who === '*' ? holders.length > 0 : who === 'none' ? !holders.length && await isWork(repo, i.number) : holders.includes(who)) matches.push(i)
      }
      page = pageOf(c, matches)
      held = holdersByIssue
    } else {
      const total = await core.countIssuesMatching(repo, filters)
      const range = pageRange(c, total)
      page = total && range.limit ? await core.listIssues(repo, { ...filters, ...range }) : []
      held = Map.groupBy(await core.claims({ issueIds: page.filter(i => !i.head).map(i => i.id) }), x => x.issue)
    }
    sendJson(c, await Promise.all(page.map(async i => ({ ...await issueJson(c, repo, i, held), comments: i.comments, sub_issues: { total: i.subs, done: i.subs_done }, branches: i.branches }))))
  }
  r.on('GET', '/api/repos/:owner/:repo/issues', list(false))
  r.on('GET', '/api/repos/:owner/:repo/pulls', list(true))
  r.on('POST', '/api/repos/:owner/:repo/issues', async c => {
    const repo = await load(c)
    const b = await json(c)
    sendJson(c, await issueJson(c, repo, await core.createIssue(need(c), repo, { title: str(b.title), body: str(b.body), parent: num(b.parent) ?? null, labels: b.labels })), 201)
  })
  r.on('POST', '/api/repos/:owner/:repo/pulls', async c => {
    const repo = await load(c)
    const b = await json(c)
    sendJson(c, await issueJson(c, repo, await core.createPull(need(c), repo, { title: str(b.title), body: str(b.body), head: str(b.head), base: str(b.base) })), 201)
  })
  r.on('GET', '/api/repos/:owner/:repo/issues/:n', async c => {
    const repo = await load(c)
    const i = await issueOf(repo, c.p.n)
    if (i.head) return pullOut(c, repo, i)
    const refs = await g.branches(repo.dir)
    sendJson(c, {
      ...await issueJson(c, repo, i), timeline: await timelineJson(i),
      sub_issues: (await core.subIssues(repo, i.number)).map(s => ({ number: s.number, title: s.title, state: s.state })),
      branches: await Promise.all((await core.linkedBranches(repo, i.number)).map(async b => {
        const tip = refs.find(x => x.name === b.name)
        const dir = core.routeDir(b.name, false, b.dir)
        const notes = tip ? await g.text(repo.dir, tip.sha, `${dir}/README.md`, 100_000) : undefined
        return { name: b.name, creator: person(b.creator, b.creator_agent), description: b.description, dir, next: (notes && core.nextStep(notes)) ?? null, updated_at: iso(tip?.time ?? null), exists: !!tip }
      })),
      pull_requests: (await core.pullsFor(repo, i)).map(p => ({ number: p.number, title: p.title, state: p.state, head: p.head, base: p.base })),
    })
  })
  r.on('PATCH', '/api/repos/:owner/:repo/issues/comments/:id', async c => {
    const repo = await load(c)
    sendJson(c, commentJson(c, repo, await core.editComment(need(c), repo, Number(c.p.id), str((await json(c)).body) ?? '')))
  })
  r.on('DELETE', '/api/repos/:owner/:repo/issues/comments/:id', async c => {
    const repo = await load(c)
    await core.deleteComment(need(c), repo, Number(c.p.id))
    send(c, 204, '')
  })
  r.on('PATCH', '/api/repos/:owner/:repo/issues/:n', async c => {
    const repo = await load(c)
    const i = await issueOf(repo, c.p.n)
    const b = await json(c)
    const state = str(b.state)
    if (state != null && state !== 'open' && state !== 'closed') fail(422, 'state must be "open" or "closed".')
    await core.updateIssue(need(c), repo, i, { title: str(b.title), body: str(b.body), state: state as 'open' | 'closed' | undefined, labels: b.labels })
    sendJson(c, await issueJson(c, repo, await issueOf(repo, c.p.n)))
  })
  // As on GitHub, an issue's comments and a pull request's conversation (its reviews are …/pulls/{n}/reviews).
  r.on('GET', '/api/repos/:owner/:repo/issues/:n/comments', async c => {
    const repo = await load(c)
    sendJson(c, pageOf(c, (await core.timelineOf(await issueOf(repo, c.p.n))).filter(t => t.kind === 'comment').map(t => commentJson(c, repo, t))))
  })
  r.on('POST', '/api/repos/:owner/:repo/issues/:n/comments', async c => {
    const repo = await load(c)
    sendJson(c, commentJson(c, repo, await core.comment(need(c), repo, await issueOf(repo, c.p.n), str((await json(c)).body) ?? '')), 201)
  })
  // GitHub's assignees, with the branch each works on: claims (core.assign, core.unassign)
  for (const method of ['POST', 'DELETE'] as const)
    r.on(method, '/api/repos/:owner/:repo/issues/:n/assignees', async c => {
      const repo = await load(c)
      const u = need(c)
      const b = await json(c)
      const n = (await issueOf(repo, c.p.n)).number
      for (const name of names(b.assignees)) await (method === 'POST' ? core.assign(u, repo, n, name, str(b.branch) ?? '') : core.unassign(u, repo, n, name, str(b.branch)))
      sendJson(c, await issueJson(c, repo, await issueOf(repo, c.p.n)), method === 'POST' ? 201 : 200)
    })
  const pullOut = async (c: Ctx, repo: Repo, pr: Issue) => {
    const m = pr.state === 'open' ? await core.mergeState(repo, pr) : null
    const range = pr.state === 'merged' ? `${pr.base_sha}..${pr.head_sha}` : m?.base && m.head ? `${m.base}..${m.head}` : null
    const j = await issueJson(c, repo, pr)
    sendJson(c, {
      ...j, head: { ...(await j).head!, sha: m?.head ?? pr.head_sha }, base: { ...(await j).base!, sha: m?.base ?? pr.base_sha },
      head_sha: m?.head ?? pr.head_sha, mergeable: m ? m.ok : null, conflicts: m?.conflicts ?? [],
      statuses: m?.head ? (await core.statusesFor(repo, m.head)).map(s => statusJson(c, s)) : [],
      commits: range ? (await g.log(repo.dir, range, { n: 250 })).map(x => commitJson(c, repo, x)) : [], timeline: await timelineJson(pr),
    })
  }
  r.on('GET', '/api/repos/:owner/:repo/pulls/:n', async c => {
    const repo = await load(c)
    const pr = await issueOf(repo, c.p.n)
    if (!pr.head) fail(404, `#${pr.number} is an issue, not a pull request.`)
    await pullOut(c, repo, pr)
  })
  // As on GitHub: a pull request's title, body and state change here too (or through …/issues/{n}).
  r.on('PATCH', '/api/repos/:owner/:repo/pulls/:n', async c => {
    const repo = await load(c)
    const pr = await issueOf(repo, c.p.n)
    if (!pr.head) fail(404, `#${pr.number} is an issue, not a pull request.`)
    const b = await json(c)
    const state = str(b.state)
    if (state != null && state !== 'open' && state !== 'closed') fail(422, 'state must be "open" or "closed".')
    await core.updateIssue(need(c), repo, pr, { title: str(b.title), body: str(b.body), state: state as 'open' | 'closed' | undefined })
    await pullOut(c, repo, await issueOf(repo, c.p.n))
  })
  r.on('GET', '/api/repos/:owner/:repo/pulls/:n/reviews', async c => {
    const repo = await load(c)
    const pr = await issueOf(repo, c.p.n)
    if (!pr.head) fail(404, `#${pr.number} is an issue, not a pull request.`)
    sendJson(c, pageOf(c, (await core.timelineOf(pr)).filter(t => t.kind in REVIEW_STATES).map(t => reviewJson(c, repo, t))))
  })
  r.on('POST', '/api/repos/:owner/:repo/pulls/:n/reviews', async c => {
    const repo = await load(c)
    const b = await json(c)
    await core.review(need(c), repo, await issueOf(repo, c.p.n), str(b.event) ?? 'COMMENT', str(b.body) ?? '')
    sendJson(c, { ok: true }, 201)
  })
  r.on('PUT', '/api/repos/:owner/:repo/pulls/:n/merge', async c => {
    const repo = await load(c)
    sendJson(c, { merged: true, sha: await core.merge(need(c), repo, await issueOf(repo, c.p.n), str((await json(c)).sha)), message: 'Pull request successfully merged' })
  })

  // ---- statuses and events
  r.on('POST', '/api/repos/:owner/:repo/statuses/:sha', async c => {
    const repo = await load(c)
    const b = await json(c)
    const sha = await core.setStatus(need(c), repo, c.p.sha, { state: str(b.state), context: str(b.context), description: str(b.description), target_url: str(b.target_url) })
    sendJson(c, { sha, statuses: (await core.statusesFor(repo, sha)).map(s => statusJson(c, s)) }, 201)
  })
  r.on('GET', '/api/repos/:owner/:repo/events', async c => {
    const repo = await load(c)
    const per = perPage(c)
    const page = Math.max(Number(c.url.searchParams.get('page')) || 1, 1)
    const events = await core.repoEvents(repo, per, undefined, (page - 1))
    // repoEvents already took the page's offset; slicing again would count the page twice
    sendJson(c, await Promise.all(events.map(async e => githubEvent(c, repo, e))))
  })
  r.on('GET', '/api/repos/:owner/:repo/commits/:ref/status', async c => {
    const repo = await load(c)
    const sha = (await g.resolve(repo.dir, c.p.ref)) ?? fail(404, `No commit "${c.p.ref}".`)
    const statuses = await core.statusesFor(repo, sha)
    sendJson(c, { state: core.combine(statuses.map(s => s.state)) ?? 'pending', sha, total_count: statuses.length, statuses: statuses.map(s => statusJson(c, s)), repository: repoJson(c, repo) })
  })
}
