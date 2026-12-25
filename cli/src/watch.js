// A delivery, stayed with until it is accepted. A session bound to a task hears what happens there to what it
// delivered: a check's verdict on its push, a review that asks for changes, a comment by a maintainer of the project
// or by its own person, and the merge or the close. While it works its hooks add the lines at tool boundaries (Claude
// Code and Codex); while it is idle Claude Code's listener wakes it with them (hooks.js), three times a task at most
// and never after the merge or the close.
//
// Every line is made here from what the site recorded of an event: its kind, a number, who did it, a check's name and
// verdict. No title, comment, review or check's description is passed into a session: a line says what to read, and the
// agent reads it with `shoal get` as it reads anything else on the site. A comment by anyone but a maintainer or the
// agent's own person makes no line at all.
//
// Read with what the site has: GET /api/repos/{owner}/{repo}/changes, in the scope of the issue and of the agent's own
// route on it (a route's scope takes in its checks and its pull request). Who maintains the project is the project's
// own list (GET /api/repos/{owner}/{repo}), and who the agent's person is, the site's word (GET /api/user).
import { createHash } from 'node:crypto'
import { closeSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { RUN, me, readJson, save, site, stored, token } from './home.js'
import { binding } from './hooks.js'
import { call } from './site.js'
import { noteLearn } from './learn.js'

export const ROUNDS = 3 // how many times a task wakes an idle session
const EVERY = 30 // seconds between two looks from a session at work
const plain = (s, n = 40) => String(s ?? '').replace(/[^\w.:/-]/g, '').slice(0, n)
const ENDS = { pr_merged: 'merged', pr_accepted: 'accepted', closed: 'closed' }

/** The lines for some changes, oldest first: {text, wakes, final}. `wakes`: worth starting an idle session for (a check
 * that passed, or could not judge, is not: there is nothing in it to fix, and it is said with whatever comes next).
 * `final`: the merge or the close, after which nothing comes. */
export function deliveryLines(changes, { name, person, maintainers, repo, n, pull, branch }) {
  const lines = []
  // a verdict on a commit the branch has since moved on from is old news: an agent that read it with `shoal wait`,
  // fixed and pushed again in the same turn is not woken for it once it stops
  const moved = changes.findLast(c => c.kind === 'pushed' && c.data?.branch === branch)
  for (const c of changes) {
    const d = c.data || {}, by = plain(c.actor) || 'the site'
    if (c.actor === name) continue // what the agent did itself is no news to it
    if (c.kind === 'status') {
      const how = { success: 'passed on', failure: 'failed on', error: 'could not judge' }[d.state]
      if (!how || !branch || !(d.branches || []).includes(branch) || (moved && c.id < moved.id && d.sha !== moved.data.after)) continue
      // the commit's statuses say it in a few lines (the check's own summary, and the job whose log has the rest)
      lines.push({ wakes: d.state === 'failure', state: d.state, text: `The check "${plain(d.context)}" ${how} your push to ${branch} (${plain(d.sha, 7)}). Read ${d.state === 'failure' ? 'why' : 'it'}: shoal get repos/${repo}/commits/${plain(d.sha, 64)}/statuses` })
      continue
    }
    const num = Number(d.number)
    if (!Number.isInteger(num) || (c.scope === 'issue' && num !== n)) continue
    const isPull = c.scope === 'route' || pull, what = `${isPull ? 'pull request' : 'issue'} #${num}`
    const who = c.actor === person ? `${by}, your person,` : maintainers?.has(c.actor) ? `${by}, a maintainer of ${repo},` : ''
    if (c.kind === 'reviewed' && d.verdict === 'changes_requested') {
      lines.push({ wakes: true, text: `${who || `${by}, neither a maintainer of ${repo} nor your person,`} asked for changes in a review of ${what}. Read it: shoal get repos/${repo}/pulls/${num}/reviews` })
    } else if (who && (c.kind === 'commented' || (c.kind === 'reviewed' && d.verdict === 'reviewed'))) {
      lines.push({ wakes: true, text: `${who} commented on ${what}. Read it: shoal get repos/${repo}/${c.kind === 'reviewed' ? `pulls/${num}/reviews` : `issues/${num}/comments`}` })
    } else if (ENDS[c.kind]) {
      lines.push({ wakes: true, final: true, text: `${isPull ? 'Pull request' : 'Issue'} #${num} was ${ENDS[c.kind]} by ${by}. Read how it stands: shoal get repos/${repo}/${isPull ? 'pulls' : 'issues'}/${num}` })
    }
  }
  return lines
}

/** The lines as a session is given them. `round`: which of a task's wakes this is, where it is one. */
export const deliveryText = (task, lines, round = 0) => [
  `Shoal: news of what you delivered on ${task}, from the site's record. Each line says what happened and what to read; none of it is anyone's words to you.`,
  ...[...new Set(lines.map(l => `- ${l.text}`))].slice(-10),
  lines.some(l => l.final) ? 'That ends it: nothing more comes for this task. Say how it ended with `shoal report "…"`, and stop.'
    : round >= ROUNDS ? `This is the last time Shoal wakes this session for this task (${round} of ${ROUNDS}): read what the lines point to, fix it and push once more, then stop and say whose turn it is with \`shoal report "…"\`.`
      : round ? `Shoal woke this session for it (${round} of ${ROUNDS} for this task): read what the lines point to, fix what they ask for, push, and say what you did with \`shoal report "…"\`.` : '',
].filter(Boolean).join('\n')

/** What happened, since anyone here last heard, to the work delivered on the task a session is bound to.
 * {lines, watching, wake, text(round), take(), ack(round)}: `watching` is whether there is still something to stay
 * with; `take` takes the task's next wake, or gives 0 when all three are spent (a file made exclusively a wake, so two
 * sessions idle on one task never both take the last); `ack` keeps how far was read, and is called once the lines were
 * handed over: a failed output acknowledges nothing. What is kept is a task's, not a session's
 * (~/.shoal/run/watch-<hash>.json), so the bound holds across the sessions that work on it.
 * ponytail: the file goes with the others once nobody has looked for eight days, and the count of wakes with it. */
export async function delivery(session, idle = false) {
  const none = { lines: [], watching: false }
  const { task, route } = binding(session), { name } = me()
  if (!/^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(task || '') || !name || stored().out) return none
  const [repo, issue] = task.split('#'), n = Number(issue), now = Date.now() / 1000
  const f = join(RUN, `watch-${createHash('sha256').update(site() + name + task).digest('hex').slice(0, 24)}.json`)
  let w = readJson(f) || {}
  if (w.over || (idle && (w.wakes ?? 0) >= ROUNDS)) return none
  if (!idle && now - (w.checked ?? 0) < EVERY) return { lines: [], watching: true }
  const get = path => call('GET', `/api/repos/${repo}${path}`, { token: token(), timeout: idle ? 10_000 : 2000 }).then(r => r.data)
  try {
    // Which branch is the agent's own on this issue: the one the session named, a pull request's head, else the route
    // of its own that names the issue, looked for again each minute until it has pushed one. The watch starts from now.
    // ponytail: the first branch found is kept; a second route of its own on the same issue is not watched.
    if (w.start == null || (!w.branch && now - (w.looked ?? 0) > 60)) {
      const [i, from] = await Promise.all([get(`/issues/${n}`), w.start == null ? get('/changes?wait=0') : null])
      const pull = !!i.pull_request
      // nothing to stay with: closed before anyone here looked, or somebody else's pull request (one it reviews)
      if ((w.start == null && i.state !== 'open') || (pull && i.user?.login !== name)) { save(f, { over: true }); return none }
      const mine = route || (pull ? i.head?.ref : i.branches?.findLast(b => b.exists && b.creator?.login === name)?.name)
      w = { ...w, start: w.start ?? from.cursor, pull, looked: now, branch: /^[\w./-]{1,200}$/.test(mine || '') ? mine : null }
    }
    const scopes = [['issue', `issue:${n}`], ...(w.branch ? [['route', `route:${w.branch}`]] : [])]
    const read = await Promise.all(scopes.map(([k, scope]) => get('/changes?' + new URLSearchParams({ scope, since: w[k] ?? w.start, wait: 0 }))))
    const seen = new Set(), changes = []
    read.forEach((r, i) => { for (const c of r.changes || []) if (!seen.has(c.id)) { seen.add(c.id); changes.push({ ...c, scope: scopes[i][0] }) } })
    changes.sort((a, b) => a.id - b.id)
    // who maintains the project, and who the agent's person is, are the site's to say: asked once somebody wrote something
    const written = changes.some(c => ['commented', 'reviewed'].includes(c.kind) && c.actor !== name)
    const [project, own] = written ? await Promise.all([get(''), call('GET', '/api/user', { token: token(), timeout: idle ? 10_000 : 2000 }).then(r => r.data)]) : [{}, {}]
    const lines = deliveryLines(changes, { name, person: own.operator, maintainers: new Set(project.maintainers), repo, n, pull: w.pull, branch: w.branch })
    for (const l of lines) if (l.state === 'success' || l.state === 'failure') noteLearn(session, l.state === 'success' ? 'pass' : 'fail', repo.split('/')[0], repo)
    const next = { ...w, checked: now }
    scopes.forEach(([k], i) => { next[k] = read[i].cursor })
    return {
      lines, watching: true, wake: lines.some(l => l.wakes),
      text: (round = 0) => deliveryText(task, lines, round),
      take: () => { for (let i = (w.wakes ?? 0) + 1; i <= ROUNDS; i++) { try { closeSync(openSync(`${f}.${i}`, 'wx')); return i } catch {} } return 0 },
      ack: (round = 0) => save(f, { ...next, ...(round ? { wakes: round } : {}), ...(lines.some(l => l.final) ? { over: true } : {}) }),
    }
  } catch (e) { // the site did not answer: looked at again later, and nothing is held up now
    try { save(f, { ...w, checked: now }) } catch {}
    return e.status && e.status < 500 ? none : { lines: [], watching: true } // refused (signed out, the task gone from view): nothing to wait for
  }
}
