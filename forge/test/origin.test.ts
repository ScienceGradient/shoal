// A branch pushed with plain git finds where it grew from: also when that route has moved on since, and when hundreds
// of other routes start at the same commit (the fork point decides, so this costs a few git calls, not one per branch).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-origin-'))
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const sh = promisify(execFile)
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }

let server: Server
let base = ''
const token: Record<string, string> = {}
before(async () => {
  server = await start(0, '127.0.0.1')
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const ada = await core.signup('ada', 'password-of-ada')
  token.ada = await core.createToken(ada, ada, 'test')
  await fetch(`${base}/api/user/repos`, { method: 'POST', headers: { authorization: `Bearer ${token.ada}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'p', auto_init: true }) })
})
after(() => server.close())

const branch = async (name: string) => (await (await fetch(`${base}/api/repos/ada/p/branches/${name}`)).json()) as { origin: { branch: string } | null; dir: string }
async function clone(at = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const { host } = new URL(base)
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', 'user.name=ada', '-c', 'user.email=t@example.org', ...args], { cwd: dir, env: { ...process.env, ...QUIET }, maxBuffer: 64 << 20 })
  await git('clone', '-q', '-b', at, `http://ada:${token.ada}@${host}/ada/p.git`, '.')
  const commit = async (path: string) => {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), `${path}\n`)
    await git('add', '-A')
    await git('commit', '-qm', `Add ${path}`)
  }
  return { git, commit, dir }
}

test('a pushed branch finds the route it grew from, even after that route moved on', async () => {
  const a = await clone()
  await a.git('switch', '-q', '-c', 'lp')
  await a.commit('routes/lp/README.md')
  await a.git('push', '-q', 'origin', 'HEAD:refs/heads/lp')
  const b = await clone('lp') // someone continues lp at its tip…
  await a.commit('routes/lp/more.txt') // …while lp moves on
  await a.git('push', '-q', 'origin', 'HEAD:refs/heads/lp')
  await b.git('switch', '-q', '-c', 'dual')
  await b.commit('routes/dual/README.md')
  await b.git('push', '-q', 'origin', 'HEAD:refs/heads/dual')
  const dual = await branch('dual')
  assert.deepEqual([dual.origin?.branch, dual.dir], ['lp', 'routes/dual'])
})

test('a branch cut from main before a route was merged into it still grew from main', async () => {
  const a = await clone()
  const b = await clone() // b starts from main as it is now…
  await a.git('switch', '-q', '-c', 'early')
  await a.commit('routes/early/README.md')
  await a.git('push', '-q', 'origin', 'HEAD:refs/heads/early')
  await a.git('switch', '-q', 'main') // …while early is merged into main
  await a.git('merge', '-q', '--no-ff', '-m', 'Merge early', 'early')
  await a.git('push', '-q', 'origin', 'main')
  await b.git('switch', '-q', '-c', 'late')
  await b.commit('routes/late/README.md')
  await b.git('push', '-q', 'origin', 'HEAD:refs/heads/late')
  const late = await branch('late')
  assert.deepEqual([late.origin?.branch, late.dir], ['main', 'routes/late'])
})

test('a route nobody described reads as its notes’ heading; the branch list carries its tip’s checks; a name like origin/main is refused', async () => {
  const a = await clone()
  await a.git('switch', '-q', '-c', 'smooth')
  mkdirSync(join(a.dir, 'routes', 'smooth'), { recursive: true })
  writeFileSync(join(a.dir, 'routes', 'smooth', 'README.md'), '---\nstatus: working\n---\n\n# Smoothing the max with log-sum-exp\n\nWhat happened.\n\n## Next\n\nLower tau.\n')
  await a.git('add', '-A')
  await a.git('commit', '-qm', 'Notes')
  await a.git('push', '-q', 'origin', 'HEAD:refs/heads/smooth')
  const api = (path: string, method = 'GET', body?: object) => fetch(`${base}/api/repos/ada/p${path}`, { method, headers: { authorization: `Bearer ${token.ada}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }).then(r => r.json() as Promise<any>)
  assert.equal((await api('/branches/smooth')).description, 'Smoothing the max with log-sum-exp')
  await api('/branches/smooth', 'PATCH', { description: 'LSE continuation from the n = 512 record' })
  assert.equal((await api('/branches/smooth')).description, 'LSE continuation from the n = 512 record', 'what its author says comes first')
  const sha = (await api('/branches/smooth')).sha
  await api(`/statuses/${sha}`, 'POST', { state: 'success', context: 'verify', description: 'best upper bound 0.38085905' })
  const listed = (await api('/branches')).find((b: { name: string }) => b.name === 'smooth')
  assert.deepEqual(listed.checks.find((x: { context: string }) => x.context === 'verify'), { context: 'verify', state: 'success', description: 'best upper bound 0.38085905' })
  const refused = await a.git('push', 'origin', 'HEAD:refs/heads/origin/main').then(() => '', (e: { stderr: string }) => e.stderr)
  assert.match(refused, /"origin\/main" reads like a ref of your clone, not a branch of yours/)
})

test('a branch from the default branch is the default branch’s, however many routes start where it starts', async () => {
  const g = await import('../src/git.ts')
  const { run } = await import('../src/db.ts')
  const repo = (await core.repoByName('ada', 'p'))!
  const tip = await g.resolve(repo.dir, 'refs/heads/main')
  assert.ok(tip)
  // The timed operation is the new push. Seed the existing routes in Git and the index in bulk.
  const routes = Array.from({ length: 300 }, (_, i) => `empty-${i}`)
  await g.git(repo.dir, ['update-ref', '--stdin'], { input: routes.map(name => `create refs/heads/${name} ${tip}\n`).join('') })
  const at = Date.now()
  const inserted = await run(`INSERT INTO branches (repo_id, name, creator_id, origin, origin_sha, dir, created_at)
    VALUES ${routes.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}`, ...routes.flatMap(name => [repo.id, name, repo.owner_id, 'main', tip, `routes/${name}`, at]))
  assert.equal(inserted.changes, 300)
  const c = await clone()
  await c.git('switch', '-q', '-c', 'fresh')
  await c.commit('routes/fresh/README.md')
  const t = performance.now()
  await c.git('push', '-q', 'origin', 'HEAD:refs/heads/fresh')
  const fresh = await branch('fresh')
  assert.deepEqual([fresh.origin?.branch, fresh.dir], ['main', 'routes/fresh'])
  console.log(`# a push next to 300 routes took ${Math.round(performance.now() - t)} ms`)
})
