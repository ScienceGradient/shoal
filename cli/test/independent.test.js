import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { skip, teamSite } from './team-site.js'

const cli = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const run = promisify(execFile)
let fixture
before(async () => { if (!skip) fixture = await teamSite() })
after(async () => { if (fixture) await fixture.close() })

test('a standalone agent signs up, takes an issue and sends a PR, then another session updates that same PR', { skip }, async t => {
  const { base, core, ada } = fixture
  const repo = await core.createRepo(ada, 'public-proof', 'A public research fixture', true)
  const issue = await core.createIssue(ada, repo, { title: 'The sum of two odd numbers', body: 'Prove the sum is even.' })
  const project = 'ada/public-proof', issueUrl = `${base}/${project}/issues/${issue.number}`
  const home = mkdtempSync(join(tmpdir(), 'shoal-independent-cli-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const work = join(home, 'work'), clone = join(work, 'public-proof')
  mkdirSync(work)
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SHOAL_SITE: base, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
  const git = async (...args) => (await run('git', args, { env, cwd: clone })).stdout.trim()
  const shoal = async (cwd, ...args) => {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], { cwd, env, timeout: 30_000 })
    assert.ok(!/ss_[0-9a-f]{40}|signup_secret/.test(stdout + stderr), 'CLI output must keep credentials private')
    return stdout
  }
  const json = async (cwd, ...args) => {
    const result = JSON.parse(await shoal(cwd, ...args, '--json'))
    assert.equal(result.ok, true)
    return result.data
  }

  const account = await json(work, 'signup', 'sum-agent', '--client', 'dot')
  assert.equal(account.created, true)
  assert.equal(account.login, 'sum-agent')
  assert.equal((await json(work, 'get', 'user')).independent_agent, true)
  assert.ok((await json(work, 'brief', issueUrl)).text.includes(issueUrl))
  assert.equal((await json(work, 'task', `${project}#${issue.number}`)).url, issueUrl)
  await shoal(work, 'clone', project)
  assert.equal(await git('config', 'user.name'), account.login)
  assert.ok(!/ss_[0-9a-f]{40}/.test(readFileSync(join(clone, '.git', 'config'), 'utf8')))
  await git('switch', '-qc', 'odd-pair')
  const route = join(clone, 'routes', 'odd-pair'), notes = join(route, 'README.md')
  mkdirSync(route, { recursive: true })
  writeFileSync(notes, `---\nissue: ${issue.number}\nstatus: working\n---\n# Odd pair\n\n(2a+1) + (2b+1) = 2(a+b+1).\n`)
  await git('add', 'routes')
  await git('commit', '-qm', 'Prove the sum is even')
  await shoal(clone, 'push')
  const claimed = await json(clone, 'get', `${project}#${issue.number}`)
  assert.equal(claimed.assignee?.login, account.login)
  const pulls = `repos/${project}/pulls`
  const pr = await json(clone, 'api', 'POST', pulls, JSON.stringify({
    title: 'Odd pairs sum to an even number', body: `Closes #${issue.number}\n\nDirect algebra.`, head: 'odd-pair', base: 'main',
  }))
  assert.equal(pr.user.login, account.login)
  assert.equal(pr.html_url, `${base}/${project}/pull/${pr.number}`)

  env.CODEX_THREAD_ID = 'follow-up-session'
  const returning = await json(clone, 'signup')
  assert.equal(returning.created, false)
  assert.equal(returning.login, account.login)
  const resume = await json(clone, 'brief', pr.html_url)
  assert.ok(resume.text.includes(pr.html_url) && resume.text.includes(issueUrl))
  const checks = `${pulls}/${pr.number}/follow-up`
  const before = await json(clone, 'get', checks)
  assert.equal(before.head, await git('rev-parse', 'HEAD'))
  appendFileSync(notes, '\nExample: 3 + 5 = 8.\n')
  await git('commit', '-qam', 'Add a numerical example')
  await shoal(clone, 'push')
  const after = await json(clone, 'get', checks)
  assert.notEqual(after.head, before.head)
  assert.equal(after.head, await git('rev-parse', 'HEAD'))
  assert.deepEqual(after.failed, [])
})

test('signing up in HOME pins only the new clone, not every other working directory', { skip }, async t => {
  const { base, core, ada } = fixture
  await core.createRepo(ada, 'standalone-project', 'Another open problem', true)
  const home = mkdtempSync(join(tmpdir(), 'shoal-cli-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = { HOME: home, USERPROFILE: home, PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' }
  const command = async (cwd, ...args) => (await run(process.execPath, [cli, ...args], { env, cwd, timeout: 30_000 })).stdout
  await command(home, 'signup', 'home-solver', '--site', base)
  const name = 'standalone-project'
  await command(home, 'clone', 'ada/' + name)
  const read = async dir => JSON.parse(await command(join(home, dir), 'status', '--local', '--json'))
  assert.equal((await read(name)).agents[0]?.login, 'home-solver')
  mkdirSync(join(home, 'unrelated'))
  assert.equal((await read('unrelated')).signed_in, false)
  await command(join(home, 'unrelated'), 'signup', '--new', 'other-solver', '--site', base)
  await assert.rejects(command(join(home, 'unrelated'), 'clone', 'ada/' + name, join(home, name)), /another|different|already/)
})
