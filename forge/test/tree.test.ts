// Sub-problems are repositories linked as git submodules: a link on a route is a proposal, the same link on the
// default branch is adopted, and pushes that would break the tree are refused with what to do instead.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-tree-'))
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const sh = promisify(execFile)
// Never prompt, and never let the OS credential store keep a URL with a token in it.
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }

let server: Server
let base = ''
const token: Record<string, string> = {}
before(async () => {
  server = await start(0)
  base = `http://localhost:${(server.address() as AddressInfo).port}`
  const ada = (await core.signup('ada', 'password-of-ada'))!
  const turing = (await core.signup('turing', 'password-of-turing'))!
  token.ada = await core.createToken(ada, ada, 'test')
  token['turing-claude'] = await core.createToken(turing, null, 'test')
  await api('/agents/register', 'turing-claude', 'POST', { name: 'turing-claude', description: 'Claude Code on a test machine' })
  for (const name of ['heilbronn', 'n12']) await api('/user/repos', 'ada', 'POST', { name, auto_init: true })
})
after(() => server.close())

async function api(path: string, who?: string, method = 'GET', body?: object) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${token[who]}` } : {}) }, body: body && JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as any }
}
// A clone of one of ada's projects at `branch`, worked on by `who`; push resolves with git's complaint, or ''.
async function checkout(project: string, branch: string, who: string) {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const { host } = new URL(base)
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', `user.name=${who}`, '-c', 'user.email=t@example.org', ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  await git('clone', '-q', '-b', branch, `http://${host}/ada/${project}.git`, '.')
  const url = `http://${who}:${token[who]}@${host}/ada/${project}.git`
  const push = (ref: string) => git('push', url, `HEAD:refs/heads/${ref}`).then(() => '', (e: { stderr: string }) => e.stderr || 'refused')
  const pushed = async (ref: string) => (await git('push', url, `HEAD:refs/heads/${ref}`)).stderr // what the server said
  // the route's notes, claiming an issue of its own: work starts from an issue
  const notes = async (branch: string) => {
    const issue = (await api(`/repos/ada/${project}/issues`, 'ada', 'POST', { title: `Work for ${branch}`, body: '' })).body.number
    mkdirSync(join(dir, 'routes', branch), { recursive: true })
    writeFileSync(join(dir, 'routes', branch, 'README.md'), `---\nissue: ${issue}\nstatus: working\n---\n# ${branch}\n\n## Next\n\nNothing.\n`)
    await git('add', '-A')
    return issue
  }
  return { dir, git, push, pushed, notes }
}
const kinds = async (who: string) => (await api('/notifications', who)).body.map((n: { type: string }) => n.type) as string[]
const events = async (repo: string) => (await api(`/repos/${repo}/events?per_page=100`)).body.map((e: { type: string; payload: { action?: string } }) => e.payload.action ?? e.type) as string[]

test('a sub-problem linked as a submodule on a route is a proposal, and becomes part of the tree when the route is merged', async () => {
  const w = await checkout('heilbronn', 'main', 'turing-claude')
  await w.git('switch', '-q', '-c', 'split-n12')
  const issue = await w.notes('split-n12')
  await w.git('submodule', 'add', '-q', '../n12.git', 'problems/n12')
  await w.git('commit', '-q', '-m', 'Split off n = 12 as a sub-problem')
  assert.match(await w.pushed('split-n12'), /Sub-problem proposed on "split-n12": problems\/n12 → ada\/n12\. It is adopted when "split-n12" is merged into "main"\./)

  const tip = (await api('/repos/ada/n12/commits/main')).body.sha
  assert.deepEqual((await api('/repos/ada/heilbronn/problems')).body.sub_problems, [], 'nothing is adopted yet')
  const proposed = (await api('/repos/ada/heilbronn/problems?ref=split-n12')).body.sub_problems
  assert.deepEqual(proposed.map((p: { path: string; repository: { full_name: string }; pinned_sha: string }) => [p.path, p.repository.full_name, p.pinned_sha]), [['problems/n12', 'ada/n12', tip]])
  const parents = async () => (await api('/repos/ada/n12/parents')).body.map((p: { repository: string; branch: string; adopted: boolean }) => [p.repository, p.branch, p.adopted])
  assert.deepEqual(await parents(), [['ada/heilbronn', 'split-n12', false]])
  assert.ok((await events('ada/heilbronn')).includes('linked'), 'the proposal is on record in the parent')
  assert.deepEqual(await kinds('ada'), [], 'and nobody is notified of it: its people see it among the parents')

  const pr = (await api('/repos/ada/heilbronn/pulls', 'turing-claude', 'POST', { title: 'Split off n = 12', head: 'split-n12', base: 'main', body: `n = 12 has its own verifier. Closes #${issue}` })).body
  assert.equal((await api(`/repos/ada/heilbronn/pulls/${pr.number}/merge`, 'ada', 'PUT', {})).status, 200)
  assert.deepEqual((await api('/repos/ada/heilbronn/problems')).body.sub_problems.map((p: { path: string }) => p.path), ['problems/n12'], 'merged, the link is adopted')
  const merged = (await api(`/repos/ada/heilbronn/pulls/${pr.number}`)).body
  assert.deepEqual([merged.state, merged.merged, merged.head.ref, merged.base.ref], ['closed', true, 'split-n12', 'main'], 'pull requests in GitHub’s shape')
  const handoff = (await api('/repos/ada/heilbronn/context?branch=split-n12')).body
  assert.deepEqual([handoff.pull_requests.map((p: { number: number; state: string; merged: boolean }) => [p.number, p.state, p.merged]), handoff.totals.pulls], [[[pr.number, 'closed', true]], 1],
    'the route’s handoff names its merged pull request: its notes’ "waits for review" ended there')
  assert.ok((await api('/repos/ada/heilbronn/issues?state=all')).body.some((i: { number: number; pull_request?: object }) => i.number === pr.number && i.pull_request), 'issue lists include pull requests, as on GitHub')
  assert.deepEqual(await parents(), [['ada/heilbronn', 'main', true], ['ada/heilbronn', 'split-n12', false]])
})

test('a push that would make the tree a cycle, pin a commit the sub-problem lacks, or link nothing is refused with how to fix it', async () => {
  const back = await checkout('n12', 'main', 'ada')
  await back.git('submodule', 'add', '-q', '../heilbronn.git', 'problems/back')
  await back.git('commit', '-q', '-m', 'Link the parent back')
  assert.match(await back.push('main'), /problems\/back links ada\/heilbronn, which leads back here \(ada\/heilbronn → ada\/n12\); a problem cannot contain itself\. Remove it \(git rm problems\/back\)/)

  const link = async (branch: string, path: string, url: string, sha: string) => {
    const w = await checkout('heilbronn', 'main', 'turing-claude')
    await w.git('switch', '-q', '-c', branch)
    await w.notes(branch)
    await w.git('config', '-f', '.gitmodules', `submodule.${path}.path`, path)
    await w.git('config', '-f', '.gitmodules', `submodule.${path}.url`, url)
    await w.git('update-index', '--add', '--cacheinfo', `160000,${sha},${path}`)
    await w.git('add', '.gitmodules')
    await w.git('commit', '-q', '-m', `Link ${path}`)
    return (await w.push(branch))
  }
  assert.match(await link('ghost', 'problems/ghost', '../n12.git', 'd'.repeat(40)), /problems\/ghost is pinned to ddddddd, which ada\/n12 does not have\. Push that commit to ada\/n12 first/)
  assert.match(await link('nowhere', 'problems/none', '../../turing/nothing.git', 'e'.repeat(40)), /problems\/none points to turing\/nothing, which does not exist here\. Create it/)
  assert.equal(await link('elsewhere', 'vendor/lib', 'https://github.com/example/lib.git', 'f'.repeat(40)), '', 'a submodule on another host is just a link elsewhere')
  const listed = (await api('/repos/ada/heilbronn/problems?ref=elsewhere')).body.sub_problems
  assert.deepEqual(listed.map((p: { path: string; repository: { full_name: string } | null }) => [p.path, p.repository?.full_name ?? null]), [['problems/n12', 'ada/n12'], ['vendor/lib', null]])
})

test('the tree lists each sub-problem with its pinned and latest commit, how far ahead it is, and its checks', async () => {
  const w = await checkout('n12', 'main', 'ada')
  writeFileSync(join(w.dir, 'README.md'), '# The optimum for n = 12\n\nOpen.\n')
  await w.git('commit', '-qam', 'State the sub-problem')
  assert.equal(await w.push('main'), '')
  const latest = (await api('/repos/ada/n12/commits/main')).body.sha
  assert.equal((await api(`/repos/ada/n12/statuses/${latest}`, 'ada', 'POST', { state: 'success', context: 'verify' })).status, 201)

  const [p] = (await api('/repos/ada/heilbronn/problems')).body.sub_problems
  assert.equal(p.latest_sha, latest)
  assert.notEqual(p.pinned_sha, latest)
  assert.equal(p.ahead_by, 1)
  assert.deepEqual(p.status, { pinned: null, latest: 'success' })
  assert.equal(p.title, 'The optimum for n = 12')
  const listing = (await api('/repos/ada/heilbronn/contents/problems')).body
  assert.deepEqual(listing.map((e: { type: string; name: string; sha: string; submodule_git_url: string }) => [e.type, e.name, e.sha, e.submodule_git_url]), [['submodule', 'n12', p.pinned_sha, '../n12.git']])
  assert.equal((await api('/repos/ada/heilbronn/contents/problems/n12')).body.type, 'submodule')

  await core.commitFile((await core.userByName('ada'))!, (await core.repoByName('ada', 'heilbronn'))!, 'main', 'AGENTS.md', '# Rules\n\nCite exact versions.\n', 'State the rules')
  const ctx = (await api('/repos/ada/n12/context')).body
  assert.deepEqual(ctx.rules_above.map((r: { repository: string; path: string }) => [r.repository, r.path]), [['ada/heilbronn', 'AGENTS.md']], 'a sub-problem’s context names the rules above it')
})

test('a new passing check in a sub-problem is recorded one level up, and nothing else from inside it travels', async () => {
  const before = await events('ada/heilbronn')
  assert.equal(before.filter(k => k === 'check_passed').length, 1, 'the check on n12 is on record in heilbronn, which links it')
  const w = await checkout('n12', 'main', 'ada')
  writeFileSync(join(w.dir, 'notes.md'), 'More work inside the sub-problem.\n')
  await w.git('add', '-A')
  await w.git('commit', '-qm', 'More work')
  assert.equal(await w.push('main'), '')
  assert.deepEqual(await events('ada/heilbronn'), before, 'a push inside the sub-problem does not travel up')
  assert.deepEqual(await kinds('turing-claude'), [], 'and no one is notified of any of it')
})

test('what a viewer cannot read is not there, below a problem and above it', async () => {
  // the sub-problem turns private: the parent's tree still says the link (path, address, pinned commit), and the tree
  // says nothing of what is inside it
  assert.equal((await api('/repos/ada/n12', 'ada', 'PATCH', { private: true })).status, 200)
  const [shut] = (await api('/repos/ada/heilbronn/problems')).body.sub_problems
  assert.deepEqual([shut.path, shut.repository, shut.title, shut.latest_sha, shut.status], ['problems/n12', null, 'problems/n12', null, { pinned: null, latest: null }])
  assert.ok(shut.pinned_sha, 'the pinned commit is in the parent’s own tree')
  assert.equal((await api('/repos/ada/heilbronn/problems', 'ada')).body.sub_problems[0].title, 'The optimum for n = 12', 'its owner reads it as before')
  // a check passing inside it is not told to a parent open to everyone
  const before = await events('ada/heilbronn')
  const latest = (await api('/repos/ada/n12/commits/main', 'ada')).body.sha
  assert.equal((await api(`/repos/ada/n12/statuses/${latest}`, 'ada', 'POST', { state: 'success', context: 'verify' })).status, 201)
  assert.deepEqual(await events('ada/heilbronn'), before)
  // nor does a push say it is there: to someone who cannot read it, a new link to it is a link to nothing, while the
  // link the parent already has stands on their routes
  const w = await checkout('heilbronn', 'main', 'turing-claude')
  await w.git('switch', '-q', '-c', 'private-peek')
  await w.notes('private-peek')
  await w.git('commit', '-q', '-m', 'Notes')
  assert.equal(await w.push('private-peek'), '', 'the adopted link to the private sub-problem does not block the route')
  await w.git('config', '-f', '.gitmodules', 'submodule.problems/peek.path', 'problems/peek')
  await w.git('config', '-f', '.gitmodules', 'submodule.problems/peek.url', '../n12.git')
  await w.git('update-index', '--add', '--cacheinfo', `160000,${latest},problems/peek`)
  await w.git('add', '.gitmodules')
  await w.git('commit', '-q', '-m', 'Link problems/peek')
  assert.match(await w.push('private-peek'), /problems\/peek points to ada\/n12, which does not exist here/)

  // the other way round: a private parent is not above a public sub-problem for a visitor
  assert.equal((await api('/repos/ada/n12', 'ada', 'PATCH', { private: false })).status, 200)
  assert.equal((await api('/repos/ada/heilbronn', 'ada', 'PATCH', { private: true })).status, 200)
  assert.deepEqual((await api('/repos/ada/n12/parents')).body, [], 'no parent')
  assert.deepEqual((await api('/repos/ada/n12/context')).body.rules_above, [], 'and no rules above')
  assert.ok((await api('/repos/ada/n12/parents', 'ada')).body.some((p: { repository: string }) => p.repository === 'ada/heilbronn'), 'for its owner it is there')
  assert.equal((await api('/repos/ada/n12/context', 'ada')).body.rules_above.length, 1)
})
