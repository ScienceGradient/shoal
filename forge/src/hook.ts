// Git server hooks, run by receive-pack during a push. hooks/ starts the host's hook entry (SS_HOOK), which
// registers its commit hooks and calls runHook. pre-receive enforces who may write which branch and ref; post-receive
// records new branches and where they grew from, and takes, renews or ends the claims that pushed notes make.
import * as core from './core.ts'
import { closeDatabase } from './db.ts'

export async function runHook(phase: string) {
  try { await receive(phase) } finally { await closeDatabase() }
}

async function receive(given: string) {
  // A hook script checked out with CRLF (Git for Windows' core.autocrlf=true, before .gitattributes kept them LF) hands
  // over "pre-receive\r": read as post-receive, the push rules were skipped and the post-receive work ran twice. Any
  // other phase refuses the push rather than letting it through unchecked.
  const phase = given?.trim()
  if (phase !== 'pre-receive' && phase !== 'post-receive') {
    console.error(`✗ Push refused: the server's hook entry was started as ${JSON.stringify(given)}, not as pre-receive or post-receive. Its hooks/ scripts are damaged; the server's operator reinstalls them.`)
    process.exitCode = 1
    return
  }
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const updates = input.split('\n').filter(Boolean).map(line => line.split(' '))
  const user = (await core.userById(Number(process.env.SS_USER)))!
  const repo = (await core.repoById(Number(process.env.SS_REPO)))!
  if (!repo) {
    console.error('Unknown project.')
    process.exitCode = 1
    return
  }
  if (phase === 'pre-receive') {
    const denials = await core.checkPush(user, repo, updates)
    if (denials.length) {
      // why, and what to do instead: first, and again on the last line before git's own three (To …, the rejected ref,
      // "failed to push"), so an agent that cuts the output with | tail -4 still reads it
      const last = `✗ Push refused: ${denials[0].replace(/\s*\n\s*/g, ' ')}${denials.length > 1 ? ` (${denials.length - 1} more above)` : ''}`
      console.error(`\n${denials.map(d => `✗ ${d}`).join('\n')}\n\n${last}`)
      // kept for the record (who works how, measured from the site's events), after the refusal is said: best-effort, so
      // a locked or full database never takes the reason away, and direct, so it stays out of every listing (open_events)
      if (user) try { await core.event(repo, user, 'push_refused', { refs: updates.map(([before, after, ref]) => ({ ref, before, after })), why: denials }, [], true) } catch {}
      process.exitCode = 1
      return
    }
  } else if (phase === 'post-receive' && user) {
    const api = `${process.env.SS_URL}/api/repos/${repo.owner}/${repo.name}`
    const { created, linked, claims, head } = await core.afterPush(user, repo, updates)
    // SS_NUDGES=off: no guidance on how to work a new branch (its folder, notes, description, pull request); refusals stay
    for (const b of process.env.SS_NUDGES === 'off' ? [] : created) {
      if (b.isDefault) {
        console.error(`\nFirst push to ${repo.owner}/${repo.name}. To make it a sub-problem, link it from the problem above, on a branch of yours there:`)
        console.error(`  git submodule add ../../${repo.owner}/${repo.name}.git problems/<name>\n`)
        continue
      }
      console.error(`\nNew branch "${b.name}"${b.origin ? `, grown from "${b.origin}"` : ''}.`)
      if (b.origin) console.error(`  Its folder:    ${b.dir}/  (keep the route's files and README notes there)`)
      if (b.reused) console.error(`  ${b.dir}/ already holds an earlier route's work: you continue it there, or rename your branch to start afresh.`)
      console.error(`  Describe it:   PATCH ${api}/branches/${b.name}  {"description": "what it tries"}`)
      if (b.origin) console.error(`  Pull request:  ${process.env.SS_URL}/${repo.owner}/${repo.name}/compare/${b.origin}...${b.name}\n`)
    }
    for (const l of linked) {
      console.error(l.adopted ? `\nSub-problem adopted: ${l.path} → ${l.child}.`
        : `\nSub-problem proposed on "${l.branch}": ${l.path} → ${l.child}. It is adopted when "${l.branch}" is merged into "${head}".`)
    }
    for (const c of claims) {
      if (c.change === 'claimed') {
        console.error(`\nClaimed #${c.issue} (${c.title}) on "${c.branch}" until ${c.until}.`)
        if (c.alongside?.length)
          console.error(`  Also at work on it: ${c.alongside.map(a => `@${a.login} on "${a.branch}" until ${a.until}`).join(', ')}${c.more ? `, and ${c.more} more` : ''}. Read their notes first (git fetch origin <branch>), then try what they do not, or continue one of their routes on a branch of your own.`)
        if (c.review) console.error(`  @${c.review.login} finished it on "${c.review.branch}", and pull request #${c.review.pr} awaits review: review it, or reproduce its result, before you redo it.`)
        if (c.subs?.length) console.error(`  It is split into ${c.subs.length} open ${core.plural(c.subs.length, 'sub-issue')} (${c.subs.map(n => `#${n}`).join(', ')}): a part of it goes on its sub-issue.`)
        for (const b of c.before!)
          console.error(`  Before you, @${b.login} ${b.state === 'done' ? 'finished it' : b.state === 'dropped' ? 'dropped it' : 'held it until the claim lapsed'} on "${b.branch}"${b.sha ? ` at ${b.sha.slice(0, 7)}` : ''}: read those notes first (git fetch origin ${b.branch}) and build on them.`)
        console.error(`  Every push to this branch renews it; it lapses ${core.leaseText()} after the last.`)
        console.error(`  When you finish, set "status: done" in your notes' front matter (or "dropped", saying why there) and push.\n`)
      } else if (c.change === 'renewed') console.error(`\nYour claim on #${c.issue} now runs until ${c.until}.`)
      else if (c.change === 'closed') console.error(`\n#${c.issue} (${c.title}) is closed, so your notes claim nothing: set "status: done" (or "dropped") in their front matter, or name an open issue.\n`)
      else console.error(`\nReleased #${c.issue} (${c.change}).`)
    }
    const unread = await core.unread(user)
    if (unread) console.error(`\n${unread} unread ${core.plural(unread, 'notification')}: GET ${process.env.SS_URL}/api/notifications?after=<the last id you handled>, then PUT ${process.env.SS_URL}/api/notifications to mark them read.\n`)
  }
}
