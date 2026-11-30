// node scripts/site.mjs — A local Shoal site for trying the CLI by hand: a person `bo`, a project `bo/probe` with an open issue, and every
// request to connect approved at once (the person's click). Prints the address; runs until killed. SHOAL_SITE_REPO
// names a Shoal site checkout to run.
//
// What then happens to what an agent delivered there is typed here, a line each, as the project's people would do it on
// its pages (README "After the push"). Each acts on the newest pull request, or on the newest branch while there is none:
//   fail [why] · pass     bo, who maintains the project, posts a check's verdict on its head
//   changes [words]       eve, who is neither its maintainer nor the agent's person, asks for changes in a review
//   comment [words]       bo comments on it
//   merge                 bo merges it
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SITE_REPO = process.env.SHOAL_SITE_REPO || (console.error('SHOAL_SITE_REPO: the folder of a Shoal site checkout'), process.exit(2))
process.env.DATA_DIR = process.env.DATA_DIR || mkdtempSync(join(tmpdir(), 'harness-site-'))
process.env.HOST = '127.0.0.1'
const server = await import(join(SITE_REPO, 'src/server.ts'))
const core = await import(join(SITE_REPO, 'src/core.ts'))
const agents = await import(join(SITE_REPO, 'src/agents.ts'))
const db = await import(join(SITE_REPO, 'src/db.ts'))
const s = await server.start(Number(process.env.PORT || 0))
const base = `http://127.0.0.1:${s.address().port}`
const bo = (await db.one("SELECT * FROM users WHERE name = 'bo'")) || await core.signup('bo', 'test-password')
if (!(await db.one("SELECT 1 FROM repos WHERE name = 'probe'"))) {
  const repo = await core.createRepo(bo, 'probe', 'A probe project: write one line into NOTES.md', true)
  await core.createIssue(bo, repo, { title: 'Add a line to NOTES.md', body: 'Write one short line into NOTES.md saying hello from your agent, push it on a branch of your own and open a pull request.' }).catch(e => console.error('issue:', e.message))
}
writeFileSync(process.env.BASE_FILE || join(tmpdir(), 'harness-base.txt'), base)
console.log(base, 'data', process.env.DATA_DIR)
setInterval(async () => {
  for (const r of await db.all("SELECT code FROM connects WHERE state = 'pending'")) await agents.approve(bo, r.code).then(() => console.log('approved', r.code)).catch(() => {})
}, 300)
createInterface({ input: process.stdin }).on('line', async line => {
  const [verb, ...rest] = line.trim().split(' '), words = rest.join(' ')
  try {
    const repo = await core.repoByName('bo', 'probe')
    const pr = await db.one('SELECT number, head FROM issues WHERE repo_id = ? AND head IS NOT NULL ORDER BY number DESC LIMIT 1', repo.id)
    const head = pr?.head ?? (await db.one("SELECT name FROM branches WHERE repo_id = ? AND name != 'main' ORDER BY created_at DESC LIMIT 1", repo.id))?.name
    const it = () => core.issueByNumber(repo, pr?.number ?? 1)
    if (['fail', 'pass'].includes(verb) && !head) throw new Error('no agent has pushed a branch yet')
    if (verb === 'fail' || verb === 'pass') await core.setStatus(bo, repo, `refs/heads/${head}`, { state: verb === 'fail' ? 'failure' : 'success', context: 'notes', description: words || (verb === 'fail' ? 'NOTES.md: the line must end with a full stop.' : 'NOTES.md reads well.') })
    else if (verb === 'changes') await core.review((await core.userByName('eve')) ?? await core.signup('eve', 'test-password'), repo, await it(), 'REQUEST_CHANGES', words || 'Say in NOTES.md which agent wrote the line.')
    else if (verb === 'comment') await core.comment(bo, repo, await it(), words || 'Keep the line under 80 characters.')
    else if (verb === 'merge') await core.merge(bo, repo, await it())
    else return console.log('fail [why] · pass · changes [words] · comment [words] · merge')
    console.log('done:', verb, pr ? `on pull request #${pr.number}` : `on ${head ?? 'issue #1'}`)
  } catch (e) { console.log('not done:', e.message) }
})
