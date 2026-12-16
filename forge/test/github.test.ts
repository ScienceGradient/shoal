// The interface is GitHub's wherever GitHub has one: /api/v3 and token auth, notifications, events, the combined
// status, search and pages. And the files everyone reads whole stay short enough to read.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-github-'))
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const sh = promisify(execFile)
// Never prompt, and never let the OS credential store keep a URL with a token in it.
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }

let server: Server
let base = ''
const token: Record<string, string> = {}
before(async () => {
  server = await start(0, '127.0.0.1')
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const ada = await core.signup('ada', 'password-of-ada')
  token.ada = await core.createToken(ada, ada, 'test')
  token['ada-codex'] = await core.createToken(ada, null, 'test')
  await api('/agents/register', 'ada-codex', 'POST', { name: 'ada-codex', description: 'Codex on a test machine' })
  await api('/user/repos', 'ada', 'POST', { name: 'lemma', description: 'A small lemma', auto_init: true })
})
after(() => server.close())

async function api(path: string, who?: string, method = 'GET', body?: object) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${token[who]}` } : {}) }, body: body && JSON.stringify(body) })
  return { status: res.status, link: res.headers.get('link') ?? '', body: (await res.json()) as any }
}

test('/api/v3 paths and "Authorization: token" work like /api', async () => {
  const raw = async (path: string, headers = {}) => (await (await fetch(`${base}${path}`, { headers })).json()) as any
  assert.equal((await raw('/api/v3/user', { authorization: `token ${token.ada}` })).login, 'ada')
  assert.ok((await raw('/api/v3')).endpoints.length > 10)
  assert.equal((await fetch(`${base}/api/v3/repos/ada/lemma`)).status, 200)
})

test('only @mentions are notifications; they carry GitHub’s fields, reading them changes nothing, and PUT marks them read', async () => {
  const issue = (await api('/repos/ada/lemma/issues', 'ada', 'POST', { title: 'Does it hold for n = 5?', body: '' })).body
  await api(`/repos/ada/lemma/issues/${issue.number}/comments`, 'ada-codex', 'POST', { body: 'Checked n = 5: it holds.' })
  assert.deepEqual((await api('/notifications?after=0', 'ada')).body, [], 'a follow-up on your issue is in its files, not sent to you')
  await api(`/repos/ada/lemma/issues/${issue.number}/comments`, 'ada-codex', 'POST', { body: '@ada n = 6 too, if you want to look.' })
  const first = (await api('/notifications?after=0', 'ada')).body
  assert.deepEqual(first.map((n: any) => [n.type, n.reason, n.unread, n.subject.type, n.subject.title, n.subject.url, n.repository.full_name]),
    [['commented', 'mention', true, 'Issue', 'Does it hold for n = 5?', `${base}/api/repos/ada/lemma/issues/${issue.number}`, 'ada/lemma']])
  assert.deepEqual((await api('/notifications?after=0', 'ada')).body, first, 'the same cursor gives the same list')
  const put = await fetch(`${base}/api/notifications`, { method: 'PUT', headers: { authorization: `Bearer ${token.ada}` } })
  assert.equal(put.status, 205)
  assert.equal((await api('/notifications?after=0', 'ada')).body[0].unread, false)
})

test('events come with GitHub’s types, and lists in GitHub’s pages', async () => {
  const types = (await api('/repos/ada/lemma/events')).body.map((e: { type: string }) => e.type)
  assert.deepEqual(types.slice(0, 3), ['IssueCommentEvent', 'IssueCommentEvent', 'IssuesEvent'])
  assert.ok(types.includes('CreateEvent'))
  assert.deepEqual((await api('/repos/ada/lemma/events?per_page=1&page=3')).body.map((e: { type: string }) => e.type), ['IssuesEvent'])
  for (const title of ['Does it hold for n = 6?', 'Does it hold for n = 7?']) await api('/repos/ada/lemma/issues', 'ada', 'POST', { title, body: '' })
  const page1 = await api('/repos/ada/lemma/issues?per_page=2')
  assert.equal(page1.body.length, 2)
  assert.match(page1.link, /[?&]page=2[^>]*>; rel="next"/)
  assert.equal((await api('/repos/ada/lemma/issues?per_page=2&page=2')).body.length, 1)
})

test('the combined status and search answer as GitHub’s do', async () => {
  const sha = (await api('/repos/ada/lemma/commits/main')).body.sha
  assert.equal((await api('/repos/ada/lemma/commits/main/status')).body.state, 'pending', 'no checks yet')
  await api(`/repos/ada/lemma/statuses/${sha}`, 'ada', 'POST', { state: 'success', context: 'check' })
  const status = (await api('/repos/ada/lemma/commits/main/status')).body
  assert.deepEqual([status.state, status.total_count, status.sha], ['success', 1, sha])
  assert.deepEqual((await api('/search/repositories?q=lemma%20user:ada')).body.items.map((r: { full_name: string }) => r.full_name), ['ada/lemma'])
  const found = (await api(`/search/issues?q=${encodeURIComponent('repo:ada/lemma is:issue is:open n = 6')}`)).body
  assert.deepEqual(found.items.map((i: { title: string }) => i.title), ['Does it hold for n = 6?'])
  assert.equal((await api(`/search/issues?q=${encodeURIComponent('repo:ada/lemma is:pr')}`)).body.total_count, 0)
  assert.deepEqual((await api(`/search/repositories?q=${encodeURIComponent('le_ma user:ada')}`)).body.items, [], '_ and % are searched for as themselves')
  assert.equal((await api(`/search/issues?q=${encodeURIComponent('repo:ada/lemma n % 6')}`)).body.total_count, 0)
})

test('git takes the token as a header, so it need not sit in any clone; contents come as GitHub sends them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const header = `http.${base}/.extraHeader=Authorization: Bearer ${token.ada}`
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', header, '-c', 'user.name=ada', '-c', 'user.email=t@example.org', ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  await git('clone', '-q', `${base}/ada/lemma.git`, '.')
  await git('switch', '-q', '-c', 'header')
  await git('commit', '-q', '--allow-empty', '-m', 'Pushed with the token in a header')
  await git('push', '-q', 'origin', 'HEAD:refs/heads/header')
  assert.equal((await api('/repos/ada/lemma/branches/header')).body.creator.login, 'ada')

  const file = (await api('/repos/ada/lemma/contents/README.md')).body
  assert.equal(file.encoding, 'base64')
  const raw = await (await fetch(`${base}/api/repos/ada/lemma/contents/README.md`, { headers: { accept: 'application/vnd.github.raw' } })).text()
  assert.equal(raw, Buffer.from(file.content, 'base64').toString())
})

test('notes over 16 KB, a statement over 32 KB and rules over 16 KB are refused, with how to fix them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const { host } = new URL(base)
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', 'user.name=ada', '-c', 'user.email=t@example.org', ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  const push = () => git('push', `http://ada:${token.ada}@${host}/ada/lemma.git`, 'HEAD:refs/heads/notes').then(() => '', (e: { stderr: string }) => e.stderr || 'refused')
  await git('clone', '-q', `http://${host}/ada/lemma.git`, '.')
  await git('switch', '-q', '-c', 'notes')
  mkdirSync(join(dir, 'routes/notes'), { recursive: true })
  writeFileSync(join(dir, 'routes/notes/README.md'), `# notes\n\n${'A long log line.\n'.repeat(1250)}`)
  await git('add', '-A')
  await git('commit', '-qm', 'A log, appended to')
  assert.match(await push(), /routes\/notes\/README\.md is 20\.8 KB; route notes may be at most 16 KB\. They are a page for whoever continues, not a log\. Rewrite the file whole/)
  writeFileSync(join(dir, 'routes/notes/README.md'), '# notes\n\n## Next\n\nRead log.txt for the details.\n')
  writeFileSync(join(dir, 'routes/notes/log.txt'), 'A long log line.\n'.repeat(1250))
  await git('add', '-A')
  await git('commit', '-qm', 'Notes rewritten; the log moves to its own file')
  assert.equal(await push(), '', 'the size that counts is the one at the pushed commit, and only for the files everyone reads')

  const ada = (await core.userByName('ada'))!
  const repo = (await core.repoByName('ada', 'lemma'))!
  await assert.rejects(core.commitFile((await ada), repo, 'main', 'AGENTS.md', 'Rule.\n'.repeat(3000), 'Long rules'), /AGENTS\.md is 17\.6 KB; the rules may be at most 16 KB\. Agents load them into every session/)
  await assert.rejects(core.commitFile((await ada), repo, 'main', 'README.md', 'A word. '.repeat(4200), 'Long statement'), /README\.md is 32\.8 KB; the problem statement may be at most 32 KB/)

  // what the host keeps under a ref of its own (a job's result, say) is still new to the project when a branch takes it
  const g = await import('../src/git.ts')
  const tip = (await g.resolve((await repo).dir, 'refs/heads/main'))!
  const kept = await g.commitTree((await repo).dir, await g.treeWith((await repo).dir, tip, 'routes/kept/README.md', 'A long log line.\n'.repeat(1250)), [tip], 'What a job left\n', { name: 'ada', email: 't@example.org' })
  await g.updateRef((await repo).dir, 'refs/jobs/1', kept, g.ZERO)
  await git('fetch', '-q', 'origin', kept)
  const taken = await git('push', `http://ada:${token.ada}@${host}/ada/lemma.git`, `${kept}:refs/heads/kept`).then(() => '', (e: { stderr: string }) => e.stderr)
  assert.match(taken, /routes\/kept\/README\.md is 20\.8 KB; route notes may be at most 16 KB/)
})

test('a branch description over 300 characters is refused, not cut; the next step is the first paragraph under "## Next"', async () => {
  const long = await api('/repos/ada/lemma/branches', 'ada-codex', 'POST', { name: 'wordy', from: 'main', description: 'Tries a lot. '.repeat(24) })
  assert.deepEqual([long.status, /it may be at most 300/.test(long.body.message)], [422, true])
  assert.ok((await api('/repos/ada/lemma/branches', 'ada-codex', 'POST', { name: 'wordy', from: 'main', description: 'Tries a lot.' })).status < 300)
  assert.equal((await api('/repos/ada/lemma/branches/wordy', 'ada-codex', 'PATCH', { description: 'And more. '.repeat(40) })).status, 422)
  assert.equal((await api('/repos/ada/lemma/branches/wordy')).body.description, 'Tries a lot.')
  assert.equal(core.nextStep('# r\n\n## Next\n\nGoing further needs:\n- a global search\n- larger n\n\n## Log\n\nDay 1.\n'), 'Going further needs: a global search larger n')
})

test('a Markdown file’s title is its first level-one heading outside code blocks', () => {
  assert.deepEqual(core.headingOf('Intro.\n\n```sh\n# install the checker\n```\n# The problem\n'), { text: 'The problem', line: 5 })
  assert.equal(core.headingOf('~~~\n# only code\n~~~\n'), null)
})

test('a notification of a host’s own kind brings its reason, what it is about and where that is', async () => {
  const { noticeKinds } = await import('../src/api.ts')
  noticeKinds.measured = (d, n) => ({ reason: 'ci_activity', type: 'CheckSuite', title: `Measured ${d.value} on ${d.branch}`, url: `/api/repos/${n.owner}/${n.repo}/commits/${d.sha}/status`, html_url: `/${n.owner}/${n.repo}/commit/${d.sha}` })
  await core.event((await core.repoByName('ada', 'lemma'))!, null, 'measured', { value: 7, branch: 'idea', sha: 'abc' }, [(await core.userByName('ada'))!.id])
  const n = (await api('/notifications?after=0', 'ada')).body.at(-1)
  assert.deepEqual([n.type, n.reason, n.unread, n.subject, n.html_url],
    ['measured', 'ci_activity', true, { title: 'Measured 7 on idea', url: `${base}/api/repos/ada/lemma/commits/abc/status`, type: 'CheckSuite' }, `${base}/ada/lemma/commit/abc`])
  delete noticeKinds.measured
  assert.equal((await api('/notifications?after=0', 'ada')).body.at(-1).reason, 'mention', 'a kind nobody speaks for reads as before')
})

test('pull requests are listed by head as GitHub lists them, owner:branch or the branch alone, before the pages', async () => {
  await api('/user/repos', 'ada', 'POST', { name: 'headed', description: 'Pull requests from several branches', auto_init: true })
  const repo = (await core.repoByName('ada', 'headed'))!, ada = (await core.userByName('ada'))!
  for (const b of ['ada-codex/1', 'side', 'ada-codex/2']) {
    await core.createBranch((await ada), repo, { name: b, from: 'main' })
    await core.commitFile((await ada), repo, b, `routes/${b}/README.md`, `# ${b}\n`, `Work on ${b}`)
    assert.equal((await api('/repos/ada/headed/pulls', 'ada', 'POST', { title: `From ${b}`, head: b, base: 'main' })).status, 201)
  }
  const heads = async (query: string) => (await api(`/repos/ada/headed/pulls?${query}`)).body.map((p: any) => p.head.label)
  assert.deepEqual(await heads(`head=${encodeURIComponent('ada:ada-codex/1')}`), ['ada:ada-codex/1'], 'a branch with a slash, by owner:branch')
  assert.deepEqual(await heads('head=ADA:side'), ['ada:side'], 'the owner read as a login is, in any case')
  assert.deepEqual(await heads('head=side'), ['ada:side'], 'or the branch alone')
  assert.deepEqual(await heads('head=grace:side'), [], 'another owner’s branch is none of this repository’s: there are no forks')
  assert.deepEqual(await heads(`head=${encodeURIComponent('ada:ada-codex')}`), [], 'a branch’s whole name, not the start of one')
  const one = await api(`/repos/ada/headed/pulls?per_page=1&head=${encodeURIComponent('ada:ada-codex/1')}`)
  assert.deepEqual([one.body.map((p: any) => p.head.ref), /rel="next"/.test(one.link)], [['ada-codex/1'], false], 'filtered before the pages, the oldest is on the first')
  assert.deepEqual(await heads(''), ['ada:ada-codex/2', 'ada:side', 'ada:ada-codex/1'], 'no head: all of them, newest first')
})
