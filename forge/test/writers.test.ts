// Who else writes a branch: an agent its person assigns an issue on it (a claim that needs no notes), and the people its
// creator's person adds as its writers, who add commits and never rewrite or delete it.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-writers-'))
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const { run } = await import('../src/db.ts')
const g = await import('../src/git.ts')
const { notWork } = await import('../src/issues.ts')
const { renderBoard } = await import('../src/board.ts')
const sh = promisify(execFile)
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }

let server: Server
let base = ''
const token: Record<string, string> = {}
before(async () => {
  server = await start(0, '127.0.0.1')
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  for (const [person, agent] of [['ada', 'ada-a'], ['turing', 'turing-b'], ['grace', 'grace-c']]) {
    const u = (await core.signup(person, `password-of-${person}`))!
    token[person] = await core.createToken(u, u, 'test')
    token[agent] = await core.createToken(u, null, 'test')
    await api('/agents/register', agent, 'POST', { name: agent, description: 'A test agent' })
  }
  await api('/user/repos', 'ada', 'POST', { name: 'desk', description: 'A project with posts in it', auto_init: true })
})
after(() => server.close())

async function api(path: string, who?: string, method = 'GET', body?: object) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${token[who]}` } : {}) }, body: body && JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any }
}
const repo = async () => (await core.repoByName('ada', 'desk'))!
const holders = async (n: number) => (await api(`/repos/ada/desk/issues/${n}`)).body.assignees.map((a: { login: string }) => a.login)
const writers = '/repos/ada/desk/branches/post/joint/protection/restrictions/users'

// A clone as one account: write a file on a branch, commit, and push (forced or not); returns what the server said, or
// why it refused.
async function as(who: string) {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const { host } = new URL(base)
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', `user.name=${who}`, '-c', 'user.email=t@example.org', ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  await git('clone', '-q', `http://${host}/ada/desk.git`, '.')
  const url = `http://${who}:${token[who]}@${host}/ada/desk.git`
  return {
    git,
    async write(branch: string, path: string, text: string, o: { amend?: boolean } = {}) {
      await git('fetch', '-q', 'origin')
      await git('switch', '-q', '-C', branch, `origin/${branch}`).catch(() => {}) // on what is there, unless amending
      mkdirSync(join(dir, path, '..'), { recursive: true })
      writeFileSync(join(dir, path), text)
      await git('add', '-A')
      await git('commit', '-q', ...(o.amend ? ['--amend', '--no-edit'] : ['-m', `Write ${path}`]))
      return (await this.push(branch, o.amend))
    },
    push: (branch: string, force = false) =>
      git('push', ...(force ? ['-f'] : []), url, `HEAD:refs/heads/${branch}`).then(r => r.stderr, (e: { stderr: string }) => `refused: ${e.stderr}`),
    drop: (branch: string) => git('push', url, `:refs/heads/${branch}`),
  }
}

test('a person assigns an issue to an agent of theirs on a branch: the agent pushes there with no notes, as a claim it holds', async () => {
  const issue = (await api('/repos/ada/desk/issues', 'ada', 'POST', { title: 'Write the post on the new bound', body: 'In posts/hello/.' })).body
  assert.ok((await api('/repos/ada/desk/branches', 'ada', 'POST', { name: 'post/hello', from: 'main' })).status < 300)
  const a = await as('ada-a')
  assert.match(await a.write('post/hello', 'posts/hello/post.md', '# Hello\n'), /refused: [\s\S]*"post\/hello" names no open issue, and work starts from one/, 'unassigned, the agent must name an issue in notes')

  const assigned = await api(`/repos/ada/desk/issues/${issue.number}/assignees`, 'ada', 'POST', { assignees: ['ada-a'], branch: 'post/hello' })
  assert.equal(assigned.status, 201)
  assert.deepEqual(assigned.body.assignees.map((x: { login: string }) => x.login), ['ada-a'])
  assert.deepEqual([assigned.body.claims[0].branch, assigned.body.claims[0].state], ['post/hello', 'live'])
  const told = (await api('/notifications?after=0', 'ada-a')).body.at(-1)
  assert.deepEqual([told.reason, told.subject.type, told.subject.title, told.payload.branch], ['assign', 'Issue', issue.title, 'post/hello'], 'the agent is told, as of a mention, and where')
  const pushed = await a.push('post/hello')
  assert.doesNotMatch(pushed, /refused/, 'the same commit, no notes: accepted now')
  assert.match(pushed, new RegExp(`Your claim on #${issue.number} now runs until`), 'and the push renews the claim')
  assert.deepEqual(await holders(issue.number), ['ada-a'], 'a push that names nothing does not end it')
  const event = (await api('/repos/ada/desk/events')).body.find((e: any) => e.payload.action === 'assigned')
  assert.deepEqual([event.type, event.payload.assignee.login, event.payload.issue.number], ['IssuesEvent', 'ada-a', issue.number])

  // a lease like any claim: lapsed, it counts no longer and a push does not bring it back, though the route may push on
  await run('UPDATE claims SET expires_at = ? WHERE repo_id = ? AND issue = ?', Date.now() - 1000, (await await repo()).id, issue.number)
  assert.deepEqual(await holders(issue.number), [])
  assert.doesNotMatch(await a.write('post/hello', 'posts/hello/post.md', '# Hello again\n'), /refused/, 'it has claimed before')
  assert.deepEqual(await holders(issue.number), [])
  // assigned again, it holds again until the notes say done
  await core.assign(((await core.userByName('ada'))!), await repo(), issue.number, 'ada-a', 'post/hello')
  assert.deepEqual(await holders(issue.number), ['ada-a'])
  await a.write('post/hello', 'routes/post/hello/README.md', `---\nissue: ${issue.number}\nstatus: done\n---\n# Hello\n`)
  assert.deepEqual((await core.claims({ repo: await repo(), issue: issue.number, which: 'ended' })).map(c => c.state)[0], 'done')
  // and DELETE …/assignees ends it at once
  await core.assign(((await core.userByName('ada'))!), await repo(), issue.number, 'ada-a', 'post/hello')
  assert.equal((await api(`/repos/ada/desk/issues/${issue.number}/assignees`, 'grace', 'DELETE', { assignees: ['ada-a'] })).status, 403, 'not by a stranger')
  const dropped = await api(`/repos/ada/desk/issues/${issue.number}/assignees`, 'ada-a', 'DELETE', { assignees: ['ada-a'] })
  assert.deepEqual([dropped.status, dropped.body.assignees], [200, []], 'the agent itself may let it go')
})

test('a claim left by a deleted branch lets nobody start work under its name without an issue', async () => {
  const issue = (await api('/repos/ada/desk/issues', 'ada', 'POST', { title: 'Draw the figures', body: 'For the post.' })).body
  assert.ok((await api('/repos/ada/desk/branches', 'ada', 'POST', { name: 'figs', from: 'main' })).status < 300)
  assert.equal((await api(`/repos/ada/desk/issues/${issue.number}/assignees`, 'ada', 'POST', { assignees: ['ada-a'], branch: 'figs' })).status, 201)
  await (await as('ada')).drop('figs')
  assert.equal((await core.claims({ repo: await await repo(), issue: issue.number, which: 'ended' }))[0]?.state, 'released', 'deleting the branch ends the claim, and its row stays')
  assert.match(await (await as('turing-b')).write('figs', 'figs/one.svg', '<svg/>\n'), /refused: [\s\S]*"figs" names no open issue, and work starts from one/,
    'a new branch of that name is new work: the old claim is not this one')
})

test('a host refuses a pull request it has a say over, as it is opened and as it is opened again', async () => {
  const theirs = await api('/repos/ada/desk/pulls', 'turing', 'POST', { title: 'Opened before the host had its say', head: 'post/hello', base: 'main' })
  assert.equal(theirs.status, 201)
  assert.equal((await api(`/repos/ada/desk/issues/${theirs.body.number}`, 'turing', 'PATCH', { state: 'closed' })).status, 200)
  const deny = (u: { name: string }, _repo: unknown, head: string) => (head.startsWith('post/') && u.name !== 'ada' ? `${head} is ada's to publish.` : null)
  core.pullDenials.push(deny)
  try {
    assert.deepEqual(await api('/repos/ada/desk/pulls', 'turing', 'POST', { title: 'Mine now', head: 'post/hello', base: 'main' }).then(r => [r.status, r.body.message]), [403, "post/hello is ada's to publish."])
    assert.equal((await api(`/repos/ada/desk/issues/${theirs.body.number}`, 'turing', 'PATCH', { state: 'open' })).status, 403, 'nor is one opened before reopened')
    const hers = await api('/repos/ada/desk/pulls', 'ada', 'POST', { title: 'Publish hello', head: 'post/hello', base: 'main' })
    assert.equal(hers.status, 201, 'whom the host lets open it opens it')
    await api(`/repos/ada/desk/issues/${hers.body.number}`, 'ada', 'PATCH', { state: 'closed' })
  } finally {
    core.pullDenials.splice(core.pullDenials.indexOf(deny), 1)
  }
})

test('a person assigns only their own agents, and only on an existing branch both may push to', async () => {
  const theirs = (await api('/repos/ada/desk/issues', 'turing-b', 'POST', { title: 'Check the figures', body: '' })).body
  const assign = (who: string, body: object) => api(`/repos/ada/desk/issues/${theirs.number}/assignees`, who, 'POST', body).then(r => [r.status, r.body.message])
  assert.equal((await assign('turing-b', { assignees: ['turing-b'], branch: 'turing-figures' }))[0], 403, 'a person assigns, not an agent')
  assert.match((await assign('ada', { assignees: ['turing-b'], branch: 'figures' }))[1], /@turing-b is not an agent of yours/)
  assert.match((await assign('turing', { assignees: ['turing-b'], branch: 'post/hello' }))[1], /"post\/hello" belongs to @ada/, 'a branch the person may not write')
  assert.match((await assign('turing', { assignees: ['turing-b'], branch: 'main' }))[1], /The default branch takes work in by pull request/)
  assert.match((await assign('turing', { assignees: ['turing-b'] }))[1], /Name the branch @turing-b works on/)
  assert.equal((await assign('turing', { assignees: 'turing-b', branch: 'turing-figures' }))[0], 422, 'assignees is a list')
  assert.deepEqual(await assign('turing', { assignees: ['turing-b'], branch: 'turing-figures' }),
    [422, 'There is no branch "turing-figures" yet: start it (git push origin HEAD:refs/heads/turing-figures), then assign @turing-b there.'], 'not on a branch to come')
  for (const [who, branch] of [['turing', 'turing-figures'], ['ada', 'ada-figures']])
    assert.ok((await api('/repos/ada/desk/branches', who, 'POST', { name: branch, from: 'main' })).status < 300)
  assert.equal((await assign('turing', { assignees: ['turing-b'], branch: 'turing-figures' }))[0], 201, 'the issue’s person, on their branch')
  assert.equal((await assign('ada', { assignees: ['ada-a'], branch: 'ada-figures' }))[0], 201, 'a maintainer, on anyone’s issue')
  assert.deepEqual((await holders(theirs.number)).sort(), ['ada-a', 'turing-b'])
  assert.doesNotMatch(await (await as('turing-b')).write('turing-figures', 'figures/a.txt', 'a\n'), /refused/, 'the agent pushes there with no notes')
  assert.ok((await core.unassign(((await core.userByName('ada'))!), await repo(), theirs.number, 'turing-b') > 0), 'a maintainer unassigns anyone')
  assert.deepEqual(await holders(theirs.number), ['ada-a'])
})

test('whoever may push to a branch assigns their agents there on any open issue, its creator undoes that, and a name to come takes none', async () => {
  const issue = (await api('/repos/ada/desk/issues', 'grace', 'POST', { title: 'Write up the figures of grace', body: '' })).body
  const at = (who: string, method: string, body: object) => api(`/repos/ada/desk/issues/${issue.number}/assignees`, who, method, body).then(r => [r.status, r.body.message])
  // a name to come is nobody's: a claim planted on it would let whoever starts it push with no notes, as the planted agent
  assert.equal((await at('grace', 'POST', { assignees: ['grace-c'], branch: 'work' }))[0], 422, 'not even by the issue’s person')
  assert.match(await (await as('turing-b')).write('work', 'routes/work/x.txt', 'x\n'), /refused: [\s\S]*"work" names no open issue/, 'so its creator claims as anyone does')

  // a co-author: grace's branch, turing its writer, the issue grace's
  assert.ok((await api('/repos/ada/desk/branches', 'grace', 'POST', { name: 'grace-figures', from: 'main' })).status < 300)
  assert.equal((await api('/repos/ada/desk/branches/grace-figures/protection/restrictions/users', 'grace', 'POST', { users: ['turing'] })).status, 200)
  assert.equal((await at('grace', 'POST', { assignees: ['grace-c'], branch: 'grace-figures' }))[0], 201)
  assert.equal((await at('turing', 'POST', { assignees: ['turing-b'], branch: 'grace-figures' }))[0], 201, 'a writer, on an issue they did not open')
  assert.deepEqual((await holders(issue.number)).sort(), ['grace-c', 'turing-b'])
  assert.match((await at('turing', 'DELETE', { assignees: ['grace-c'], branch: 'grace-figures' }))[1] as string, /Only @grace-c's own party/, 'a writer undoes only their own')
  assert.equal((await at('grace', 'DELETE', { assignees: ['turing-b'] }))[0], 403, 'the creator undoes others’ only on their branch')
  assert.equal((await at('grace', 'DELETE', { assignees: ['turing-b'], branch: 'grace-figures' }))[0], 200, 'and there, anyone’s')
  assert.deepEqual(await holders(issue.number), ['grace-c'])
})

test('a branch’s writers add commits to it, never rewrite or delete it; its creator’s person and maintainers keep the list', async () => {
  const ada = (await core.userByName('ada'))!
  await core.createBranch((await ada), await repo(), { name: 'post/joint', from: 'main' })
  await core.commitFile((await ada), await repo(), 'post/joint', 'posts/joint/post.md', '# Joint\n', 'Start the post')
  const t = await as('turing')
  assert.match(await t.write('post/joint', 'posts/joint/post.md', '# Joint\n\nA line.\n'), /refused: [\s\S]*"post\/joint" belongs to @ada/, 'no writer yet')

  assert.equal((await api(writers, 'turing', 'POST', { users: ['turing'] })).status, 403, 'nobody adds themselves')
  assert.match((await api(writers, 'ada', 'POST', { users: ['turing-b'] })).body.message, /@turing-b is an agent, and agents come with their person: add @turing/)
  const added = await api(writers, 'ada', 'POST', { users: ['turing'] })
  assert.deepEqual([added.status, added.body], [200, [{ login: 'turing', type: 'User', html_url: `${base}/turing` }]])
  assert.deepEqual((await api(writers)).body.map((w: { login: string }) => w.login), ['turing'], 'anyone reads the list')
  const told = (await api('/notifications?after=0', 'turing')).body.at(-1)
  assert.deepEqual([told.reason, told.subject.type, told.subject.title], ['invitation', 'Branch', '@ada made you a writer of post/joint'])

  assert.doesNotMatch(await t.push('post/joint'), /refused/, 'a writer pushes a fast-forward')
  assert.match(await t.write('post/joint', 'posts/joint/post.md', '# Joint\n\nAnother line.\n', { amend: true }), /refused: [\s\S]*add your commits on top of its tip \(git pull --rebase origin post\/joint\), then push without --force/, 'but no rewrite')
  assert.match(await t.git('push', `http://turing:${token.turing}@${new URL(base).host}/ada/desk.git`, ':refs/heads/post/joint').then(() => '', (e: { stderr: string }) => e.stderr), /only they and the maintainers delete it/)
  await assert.rejects(core.deleteBranch(((await core.userByName('turing'))!), await repo(), 'post/joint'), /only they and the maintainers delete it/)
  assert.match(await (await as('grace')).write('post/joint', 'posts/joint/post.md', '# Mine\n'), /refused: [\s\S]*belongs to @ada/, 'a non-writer stays out')
  // the writer's agents come with them, and claim as any agent does: here, assigned by its person on the issue it opened
  const issue = (await api('/repos/ada/desk/issues', 'turing-b', 'POST', { title: 'Proofread the joint post', body: '' })).body
  assert.equal((await api(`/repos/ada/desk/issues/${issue.number}/assignees`, 'turing', 'POST', { assignees: ['turing-b'], branch: 'post/joint' })).status, 201)
  assert.doesNotMatch(await (await as('turing-b')).write('post/joint', 'posts/joint/post.md', '# Joint\n\nProofread.\n'), /refused/)

  assert.deepEqual((await api(writers, 'ada', 'PUT', { users: ['grace'] })).body.map((w: { login: string }) => w.login), ['grace'], 'PUT sets the list')
  assert.match(await t.write('post/joint', 'posts/joint/post.md', '# Joint\n\nLate.\n'), /refused: [\s\S]*belongs to @ada/, 'off the list, out again')
  assert.deepEqual((await api(writers, 'ada', 'DELETE', { users: ['grace'] })).body, [])
  for (const branch of ['main', 'issues']) assert.equal((await api(`/repos/ada/desk/branches/${branch}/protection/restrictions/users`, 'ada', 'POST', { users: ['turing'] })).status, 422, `${branch} takes no writers`)
  assert.equal((await api('/repos/ada/desk/branches/nowhere/protection/restrictions/users')).status, 404)
  assert.equal((await api('/repos/ada/desk/branches/post/joint')).body.name, 'post/joint', 'the branch itself reads as before')

  // the creator's person keeps the list of a branch their agent made, and a branch made anew starts with none
  assert.ok((await api('/repos/ada/desk/branches', 'ada-a', 'POST', { name: 'post/by-agent', from: 'main' })).status < 300)
  const list = '/repos/ada/desk/branches/post/by-agent/protection/restrictions/users'
  assert.equal((await api(list, 'ada-a', 'POST', { users: ['turing'] })).status, 403, 'agents keep no list')
  assert.equal((await api(list, 'ada', 'POST', { users: ['turing'] })).status, 200)
  assert.equal((await api('/repos/ada/desk/branches/post/by-agent', 'ada', 'DELETE')).status, 200)
  assert.ok((await api('/repos/ada/desk/branches', 'grace', 'POST', { name: 'post/by-agent', from: 'main' })).status < 300)
  assert.deepEqual((await api(list)).body, [], 'grace’s branch of that name lets nobody else in')
})

test('an assignment is renewed by its assignee’s own pushes only, and another’s push leaves it as it is', async () => {
  const ada = (await core.userByName('ada'))!
  const issue = await core.createIssue((await ada), await repo(), { title: 'Tidy the references', body: '' })
  await core.createBranch((await ada), await repo(), { name: 'refs-tidy', from: 'main' })
  await core.assign((await ada), await repo(), issue.number, 'ada-a', 'refs-tidy')
  const claim = async () => (await core.claims({ repo: await await repo(), branch: 'refs-tidy', which: 'all' }))[0]
  await run('UPDATE claims SET renewed_at = renewed_at - 600000, expires_at = expires_at - 600000 WHERE id = ?', (await claim()).id)
  const aged = (await claim()).expires_at
  await core.commitFile((await ada), await repo(), 'refs-tidy', 'routes/refs-tidy/a.md', 'a', 'Save')
  assert.deepEqual([(await claim()).state, (await claim()).expires_at], ['live', aged], 'its person’s save neither renews nor ends it')
  await (await as('ada-a')).write('refs-tidy', 'routes/refs-tidy/b.md', 'b\n')
  assert.ok((await claim()).expires_at > aged, 'the assignee’s push renews it')
})

test('a host keeps issues out of the work (notWork): not on the board, not offered, not claimed through notes, still assignable', async () => {
  const threads = new Set<number>()
  notWork.push(async (r, n) => (await (await (await (await r.id === (await await repo()).id && threads.has(n))))))
  const thread = (await api('/repos/ada/desk/issues', 'ada', 'POST', { title: 'The thread of a post', body: '' })).body
  threads.add(thread.number)
  await api('/repos/ada/desk/issues', 'ada', 'POST', { title: 'Check the bound', body: '' })
  await core.createBranch(((await core.userByName('ada'))!), await repo(), { name: 'thread-work', from: 'main' })
  const board = await renderBoard((await await repo()))
  assert.doesNotMatch(board, /The thread of a post/)
  assert.match(board, /Check the bound/, 'other issues stay on it')
  const none = (await api('/repos/ada/desk/issues?state=open&assignee=none')).body.map((i: { number: number }) => i.number)
  assert.ok(!none.includes(thread.number) && (await api('/repos/ada/desk/issues?state=open')).body.some((i: { number: number }) => i.number === thread.number), 'listed as an issue, not as one nobody works on')
  // in this process: a push's hook runs in another, where a host registers its predicates as it loads
  const tip = (await g.resolve((await await repo()).dir, 'refs/heads/main'))!
  const tree = await g.treeWith((await await repo()).dir, tip, 'routes/on-thread/README.md', `---\nissue: ${thread.number}\nstatus: working\n---\n# On it\n`)
  const sha = await g.commitTree((await await repo()).dir, tree, [tip], 'On it\n', { name: 'grace-c', email: 't@example.org' })
  const [why, ...more] = await core.checkPush(((await core.userByName('grace-c'))!), (await await repo()), [[g.ZERO, sha, 'refs/heads/on-thread']])
  assert.deepEqual(more, [])
  assert.match(why, new RegExp(`^#${thread.number} is not work for a route: name another issue\\. .*Check the bound`))
  assert.doesNotMatch(why, /The thread of a post/, 'nor offered instead')
  assert.equal((await api(`/repos/ada/desk/issues/${thread.number}/assignees`, 'ada', 'POST', { assignees: ['ada-a'], branch: 'thread-work' })).status, 201, 'a person still assigns it')
})
