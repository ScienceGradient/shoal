// The board: BOARD.md at the root of a project's issues branch, the list work is dispatched from. Every open issue with
// who works on it, or that it is free, or finished and waiting for review; sub-issues under their parent; and where the
// default branch stands by the project's checks. The site writes it whole, under a cap, from the issues and claims, so it
// cannot drift from them; nobody else writes it. It holds no clock, so it is rewritten only when what it says changed. A
// host adds sections of its own (boardSections).
import * as g from './git.ts'
import { bySite, checksText, clip, defaultBranch, defaultTip, issueCounts, plural, repoById, statusesFor, type Repo } from './core.ts'
import { all } from './db.ts'
import { bot, ISSUES_BRANCH, standings, writeIssueFiles, type Claim, type Standing } from './issues.ts'
import { titleAt } from './links.ts'

export const BOARD = 'BOARD.md'
const CAP = 12_000
// A host's sections, after the head: each gives Markdown (starting with "## "), or nothing.
export const boardSections: ((repo: Repo) => Promise<string | null | undefined> | string | null | undefined)[] = []

const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16)
const workers = (cs: Claim[]) => `${cs.slice(0, 3).map(c => `@${c.login} on \`${c.branch}\` until ${hhmm(c.expires_at)}`).join(', ')}${cs.length > 3 ? `, and ${cs.length - 3} more` : ''}`
const said = (s: Standing) =>
  s.is === 'split' ? 'worked on through its sub-issues'
    : s.is === 'held' ? `${workers(s.claims)}${s.review ? `; pull request #${s.review.pr} by @${s.review.login} awaits review` : ''}`
      : s.is === 'review' ? `finished by @${s.review.login}, pull request #${s.review.pr} awaits review`
        : s.is === 'done' ? `**free**; done before by @${s.claim.login} on \`${s.claim.branch}\`` : '**free**'

export async function renderBoard(repo: Repo) {
  const head = await defaultBranch(repo)
  const tip = await defaultTip(repo)
  const title = (tip && (await titleAt(repo, tip))) ?? `${repo.owner}/${repo.name}`
  const open = await standings(repo)
  const count = (...is: Standing['is'][]) => open.filter(i => is.includes(i.standing.is)).length
  const prs = (await issueCounts(repo, true)).open
  const out = [`# Board: ${title}`, '',
    '*Written by the site from the issues and claims, never by hand; times are UTC. A claim says who works on what and keeps nobody out: name an issue in your notes to work on it, read the notes of whoever else does, or open an issue for what is not there yet.*', '',
    `**${open.length}** open ${plural(open.length, 'issue')}, **${count('free', 'done')}** that nobody works on, **${count('held')}** worked on; **${prs}** open pull ${plural(prs, 'request')}.`, '']
  if (tip) out.push(`\`${head}\` at ${tip.slice(0, 7)}: ${checksText((await statusesFor(repo, tip)).filter(s => !bySite(s)), 160) || 'no checks on it yet'}.`, '')
  for (const section of boardSections) {
    const md = await section(repo)
    if (md) out.push(md.trim(), '')
  }
  if (open.length) {
    const known = new Set(open.map(i => i.number))
    const subsOf = Map.groupBy(open.filter(i => i.parent != null && known.has(i.parent)), i => i.parent!)
    const lines = (i: (typeof open)[number], depth: number): string[] => [`${'  '.repeat(depth)}- #${i.number} ${clip(i.title, 100)}: ${said(i.standing)}`, ...(subsOf.get(i.number) ?? []).flatMap(s => lines(s, depth + 1))]
    out.push('## Open issues', '', ...open.filter(i => i.parent == null || !known.has(i.parent)).flatMap(i => lines(i, 0)), '')
  }
  let text = `${out.join('\n').trim()}\n`
  if (text.length > CAP) {
    const cut = text.lastIndexOf('\n', CAP - 200)
    text = `${text.slice(0, cut)}\n\n*The board stops here, at its cap of ${CAP / 1000} KB; the full list is GET /api/repos/${repo.owner}/${repo.name}/issues.*\n`
  }
  return text
}

// Writes the board when what it says changed. What each board said is kept as it was last read or written: this is the
// only writer of BOARD.md, in the server's process (startBoards), so git is read only the first time after a start.
const boards = new Map<number, string>()
export async function refreshBoard(repo: Repo) {
  const text = await renderBoard(repo)
  const was = boards.get(repo.id) ?? (await g.text(repo.dir, `refs/heads/${ISSUES_BRANCH}`, BOARD, CAP * 2))
  if (was !== text) await writeIssueFiles(repo, await bot(), [{ path: BOARD, content: text }], 'Board: where the work stands')
  boards.set(repo.id, text)
  return was !== text
}

// In the server's process: each project with new events gets its board rewritten, at most once every `every` ms.
export function startBoards(every = Number(process.env.SS_BOARD_EVERY ?? 60) * 1000) {
  if (process.env.SS_BOARD === 'off') return // no BOARD.md at all (an experiment that gives agents no site-written summary)
  let after = 0 // the last event seen; the first tick takes every project that has any
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      for (const m of await all<{ repo_id: number; last: number }>('SELECT repo_id, MAX(id) AS last FROM open_events WHERE id > ? GROUP BY repo_id', after)) {
        after = Math.max(after, m.last)
        const repo = await repoById(m.repo_id)
        if (repo) await refreshBoard(repo).catch(async e => console.error(`board of ${repo.owner}/${repo.name}: ${(e as Error).message}`))
      }
    } catch (e) {
      // a tick that cannot read (the database closed under it, as at a test's end, or busy) waits for the next one: its
      // rejection would reach no one, and a server that exits on an unhandled rejection would go down with it
      console.error(`boards: ${(e as Error).message}`)
    } finally {
      busy = false
    }
  }
  setTimeout(tick, 2000).unref()
  setInterval(tick, every).unref()
}
