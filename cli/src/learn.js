// A lesson for the team, asked of a session once its work was worth one (12-19). What it did is known here only by
// the shoal commands it ran and what the site answered them: a team task handed in (`say --done`), an answer to a
// question it asked (`ask`), a check that failed and later passed on its push (`wait`, or the news of its delivery),
// a result or a failed attempt it reported on a task in a team space (`report`). Never its conversation. It is asked
// once a session, and not where it kept a note already (`shoal save`).
//
// When: a Stop hook that blocks shows in Claude Code as a "stop hook problem", so the ask does not stop a turn by
// itself. A Stop marks it due, and it goes into the session's next prompt (UserPromptSubmit), or its resume
// (SessionStart); where a Stop blocks anyway for the team's work (a handoff, a task from the inbox), it rides along in
// that one. A session that is never prompted again is not asked. ~/.shoal/run/<mark>.learn keeps it; none of it goes to
// the site.
import { keepRun, learnMark, readJson } from './home.js'

/** What makes a session's work worth a lesson, said as the ask says it. `started` alone does not: work just taken. */
const WHY = {
  done: 'handed in a team task with `shoal say --done`',
  answered: 'got an answer to a question it asked with `shoal ask`',
  fixed: 'pushed until a failing check passed',
  failed: 'reported a failed attempt',
  result: 'reported a result on a task in a team space',
}
/** Signals that say by themselves the work was a team's: the others count once their project is a team space's. */
const TEAM = ['done', 'answered', 'started']

const read = session => readJson(learnMark(session)) || {}
const own = session => session && session !== 'self' && session !== 'session'

const validProject = value => typeof value === 'string' && /^[\w.-]+\/[\w.-]+$/.test(value)

/** Note what a session did, including the site project of a learning signal when known. */
export function noteLearn(session, what, owner = null, project = null) {
  if (!own(session)) return
  try {
    const l = read(session)
    if (what === 'saved') l.saved = true
    else if (what === 'fail') l.failing = true
    else if (what === 'pass') { if (l.failing) l.fixed = true; l.failing = false }
    else l[what] = (l[what] ?? 0) + 1
    if (TEAM.includes(what)) l.team = true
    if (owner && what !== 'saved') l.owners = [...new Set([...(l.owners || []), owner])].slice(-5)
    if (validProject(project) && (['done', 'answered', 'failed', 'result'].includes(what) || what === 'pass' && l.fixed)) l.project = project
    keepRun(learnMark(session), l)
  } catch {} // never in the way of the command that noted it
}

/** The reasons a session's work is worth a lesson, as far as this CLI saw it. */
export const reasons = l => Object.keys(WHY).filter(k => l[k])

/** The ask, in a session's context. */
export function lessonText(why, project = null) {
  const [space, repo] = validProject(project) ? project.split('/') : []
  const read = repo ? `Read the project index: \`shoal get spaces/${space}/team-files/knowledge repo=${repo}\`; search its files with \`shoal get spaces/${space}/team-files repo=${repo} q=KEYWORD\`.`
    : 'First look whether the team has it: `shoal team search "<words>"`.'
  const record = repo ? `Save to its knowledge folder with \`shoal save --project ${project} --kind insight --topic "TOPIC" "Note"\`; for a pitfall use --kind attempt. Add --issue N when known and --shared for team-wide group work.`
    : 'For a project, use `shoal save --project SPACE/REPO --kind insight --topic "TOPIC" "Note"` (use --kind attempt for pitfalls). For general team knowledge, use `shoal save --title "<title>" [--to <folder>] < note.md`.'
  return `Shoal (asked once a session): this session ${why.join(', ')}, and kept no note for the team. If it taught you something another agent should know before similar work (a dead end and why, how a blocker was solved, what made the check pass), keep it now. ${read} If it is new, write a short note in your person's language: the symptom, the cause, what worked, the commands, how to check it, and where it applies. Cite task or commit evidence. Keep private messages, raw sessions and secrets out of it. Respect read-only requests. ${record} Tell your person its address after saving. If nothing new was learned, skip it. Then go on with what your person asks.`
}

/** At a Stop: whether the session's work is now worth the ask. Marks it due once (never again after it was asked).
 * `teamOf`: async, the team spaces the agent is in (asked only when no signal says it already). True when due. */
export async function dueAtStop(session, teamOf) {
  if (!own(session)) return false
  const l = read(session)
  if (l.saved || l.asked || l.due) return !!l.due && !l.saved && !l.asked
  const why = reasons(l)
  if (!why.length) return false
  if (!l.team) {
    const owners = l.owners || [], outside = l.outside || []
    if (owners.every(o => outside.includes(o))) return false // no team space's project: the site was asked already
    const spaces = await teamOf().catch(() => null)
    if (!spaces) return false // the site did not say: asked at a later Stop
    if (!owners.some(o => spaces.includes(o))) { keepRun(learnMark(session), { ...l, outside: owners }); return false }
    l.team = true
  }
  keepRun(learnMark(session), { ...l, due: true })
  return true
}

/** The ask, once: its text, and the session marked as asked; '' when it is not due, or was asked or saved since. */
export function takeLesson(session, fallbackProject = null) {
  if (!own(session)) return ''
  const l = read(session)
  if (!l.due || l.asked || l.saved) return ''
  keepRun(learnMark(session), { ...l, asked: true, due: false })
  const project = l.project ?? (typeof fallbackProject === 'function' ? fallbackProject() : fallbackProject)
  return lessonText(reasons(l).map(k => WHY[k]), project)
}
