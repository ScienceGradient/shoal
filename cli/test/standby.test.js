// `shoal standby` and `shoal relay` against a real local Shoal site (test/team-site.js). Only the model clients are
// stand-ins (fixtures/fake-client.mjs, the same fixture as the site's own test/team-standby.test.ts, which this follows):
// the listener, its HTTP waits, the messages, receipts and git are real. Every listener runs as a process in a home
// folder of its own, with a PATH that holds only the fake client and git, so no installed client or key is ever used.
// Skipped without a site and a test database (test/team-site.js).
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { skip, teamSite } from './team-site.js'

const CLI = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const FAKE = fileURLToPath(new URL('../fixtures/fake-client.mjs', import.meta.url))
const GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
const sleep = ms => new Promise(r => setTimeout(r, ms))
let t, api, ada, feed, elsewhere, waiting, repo, sha, siteKey
const workers = []

/** Run shoal once: its code, stdout and stderr. */
function shoal(w, args, { env = {}, input = '' } = {}) {
  return new Promise(done => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...w.env, ...env }, cwd: w.home })
    let out = '', err = ''
    p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { err += b })
    p.on('close', code => done({ code, out, err }))
    p.stdin.end(input)
  })
}
/** A request as ada (a browser session) that must answer `status`; its JSON. */
async function req(path, data, status = data ? 201 : 200, as = ada) {
  const r = await t.request(as, path, data)
  assert.equal(r.status, status, `${path} ${r.text.slice(0, 300)}`)
  return r.json
}
const messages = async (path = feed) => (await req(path)).messages
const deliveries = async (id, path = feed) => (await messages(path)).find(m => m.id === id).deliveries

/** A home folder signed in as a new agent of ada's, a PATH with the fake client and git only, and its listener. */
async function worker(client, name, flags = [], { start = true } = {}) {
  await t.agent(t.ada, name)
  const home = t.home(name, client), bin = join(home, 'bin')
  const tool = join(bin, client === 'codex' ? 'codex' : 'claude')
  mkdirSync(bin)
  symlinkSync(GIT, join(bin, 'git'))
  writeFileSync(tool, `#!/bin/sh\nFAKE_TOOL='${tool}' exec '${process.execPath}' '${FAKE}' "$@"\n`, { mode: 0o700 })
  // a listener never inherits its caller's repository
  const env = { HOME: home, SHOAL_APP_DIRS: '', PATH: bin, TERM: 'dumb', GIT_DIR: join(home, 'unrelated.git') }
  // a folder an older kit left: never shared with the new automatic workspace
  const legacy = join(home, '.shoal', 'teams', t.space, 'workspace')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'unrelated.txt'), 'keep this old draft')
  // the plan's usage was just read: a listener's own reading of it (which runs the client) is a test of its own
  mkdirSync(join(home, '.shoal', 'run'), { recursive: true })
  writeFileSync(join(home, '.shoal', 'run', 'usage-at-' + client), '{}')
  const w = { name, client, home, env, tool, release: tool + '.release', log: '' }
  w.status = async () => {
    const r = await shoal(w, ['standby', t.space, 'status', '--client', client, '--json'])
    assert.equal(r.code, 0, r.err)
    return JSON.parse(r.out).data
  }
  w.calls = () => existsSync(tool + '.calls') ? readFileSync(tool + '.calls', 'utf8').split('\n').slice(0, -1).map(l => JSON.parse(l)) : []
  w.start = (more = flags) => {
    w.child = spawn(process.execPath, [CLI, 'standby', t.space, 'run', '--client', client, '--operator', 'ada', ...more,
      ...(client === 'codex' ? [] : ['--model', 'claude-opus-5-5'])], { env, cwd: home })
    w.child.stdin.end()
    w.child.stdout.resume()
    w.child.stderr.on('data', b => { w.log = (w.log + b).slice(-800) })
    workers.push(w)
  }
  if (start) w.start()
  return w
}
async function until(what, check, timeout = 15_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(100)) {
    if (await check()) return
    const dead = workers.find(w => w.child && w.child.exitCode !== null && !w.stopping)
    if (dead) assert.fail(`${what}: @${dead.name}'s listener ended (${dead.child.exitCode}): ${dead.log}`)
  }
  assert.fail(`${what} (timed out) ${workers.map(w => `@${w.name}: ${w.log}`).join(' ')}`)
}
const online = async n => (await req(api + '/listener')).agents.filter(a => a.online).length === n

before(async () => {
  if (skip) return
  t = await teamSite()
  ada = await t.web(t.ada)
  api = '/api/spaces/' + t.space
  siteKey = createHash('sha256').update(t.base).digest('hex').slice(0, 12)
  const other = await t.core.createOrg(t.ada, 'second-lab', '')
  repo = await t.core.createRepo(t.org, 'training', '', false, { by: t.ada, private: true })
  const rows = 'id,label\n' + Array.from({ length: 12 }, (_, i) => `row${i + 1},train\n`).join('')
  sha = await t.core.commitFile(t.ada, repo, 'main', 'data/rows.csv', rows, 'Add training rows')
  await t.core.commitFile(t.ada, repo, 'main', 'data/rows.csv', rows + 'row13,train\n', 'One more row', sha)
  feed = `${api}/groups/${(await req(api + '/groups', { name: 'Review' })).id}/messages`
  elsewhere = `/api/spaces/${other.name}/groups/${(await req(`/api/spaces/${other.name}/groups`, { name: 'Review' })).id}/messages`
  waiting = new Set()
  t.server.on('request', (rq, rs) => {
    if (rq.method !== 'POST' || rq.url !== api + '/listener/take') return
    waiting.add(rs)
    rs.once('close', () => waiting.delete(rs))
  })
})
after(async () => {
  for (const w of workers) if (w.child?.exitCode === null) w.child.kill('SIGKILL')
  if (t) await t.close()
})

let codex, claude, task
test('standby refuses what it cannot do before it registers anything', { skip }, async () => {
  codex = await worker('codex', 'code-bot', [], { start: false })
  const bad = async (args, code, type, pattern) => {
    const r = await shoal(codex, ['standby', ...args, '--json'])
    assert.equal(r.code, code, `${args.join(' ')}: ${r.err}${r.out}`)
    const e = JSON.parse(r.err).error
    assert.equal(e.type, type, JSON.stringify(e))
    if (pattern) assert.match(e.message, pattern)
    return e
  }
  // usage: a space, an action, known flags once each, a trust that is read-only or full, --cwd only with full trust
  for (const args of [[], [t.space], ['bad space', 'run'], [t.space, 'go'], [t.space, 'run', '--colour', 'x'], [t.space, 'run', '--trust'],
    [t.space, 'run', '--trust', 'some'], [t.space, 'run', '--cwd', codex.home], [t.space, 'run', '--client', 'gemini'],
    [t.space, 'run', '--model', '-bad'], [t.space, 'status', '--operator', 'ada'], [t.space, 'run', '--client', 'codex', '--client', 'codex']])
    await bad(args, 2, 'invalid', /standby SPACE/)
  await bad([t.space, 'run', '--client', 'claude-code', '--dm-cwd', codex.home], 2, 'invalid', /dm-cwd/)
  mkdirSync(join(codex.home, 'repo', '.git'), { recursive: true })
  await bad([t.space, 'run', '--dm-cwd', join(codex.home, 'repo')], 2, 'invalid', /non-Git/)
  await bad([t.space, 'run', '--trust', 'full', '--cwd', join(codex.home, 'nowhere')], 2, 'invalid', /existing directory/)
  // an agent of another client is not signed in here
  await bad([t.space, 'status', '--client', 'claude-code'], 3, 'auth', /claude-code/)
  // a setup command copied from another person fails before it registers or installs a service
  for (const action of ['run', 'on']) await bad([t.space, action, '--operator', 'bob', '--trust', 'full'], 1, 'denied', /not run by @bob/)
  for (const action of ['run', 'off', 'on']) await bad([t.space, action, '--agent', 'other-bot'], 1, 'denied', /other-bot/)
  assert.equal((await codex.status()).online, false)
  assert.ok(!existsSync(join(codex.home, 'Library', 'LaunchAgents')))
  // an older listener that is running cannot be upgraded under it by a heartbeat of the new one
  const legacy = async action => {
    const r = await t.request('code-bot', `${api}/listener/${action}`, { worker: 'legacy-test-worker', client: 'codex' })
    assert.equal(r.status, 200, r.text)
  }
  await legacy('heartbeat')
  await bad([t.space, 'on'], 1, 'conflict', /off before upgrading/)
  assert.equal((await codex.status()).kit, null)
  await legacy('offline')
  assert.ok(!existsSync(join(codex.home, 'Library', 'LaunchAgents')))
})

test('two clients listen in one space: one mention wakes both, results come back as replies, a busy listener queues', { skip }, async () => {
  codex.start()
  claude = await worker('claude-code', 'data-bot')
  await until('both listeners online', () => online(2))
  // a second listener for the same agent and team on this computer is refused
  const twice = await shoal(codex, ['standby', t.space, 'run', '--json'])
  assert.equal(twice.code, 1)
  assert.match(JSON.parse(twice.err).error.message, /already runs/)
  await req(elsewhere, { text: '@code-bot other-team-only' })
  await req(feed, { decision: true, text: 'Skip the CSV header.' })
  await until('two waiting takes', () => waiting.size === 2)
  const sent = Date.now()
  const bob = await t.web(t.bob)
  task = await req(feed, { text: `@code-bot @data-bot count the training rows /${t.space}/training/blob/${sha}/data/rows.csv` }, 201, bob)
  await until('both clients started', () => [codex, claude].every(w => w.calls().length === 1))
  const latency = Date.now() - sent
  assert.ok(latency < 4000, `woken by the message, not the poll's timeout (${latency} ms)`)
  for (const w of [codex, claude]) {
    const d = (await deliveries(task.id)).find(r => r.name === w.name)
    assert.ok(d.received_at && d.started_at >= d.received_at && !d.completed_at)
    const s = await w.status()
    assert.deepEqual([s.name, s.space, s.online, s.client, s.busy, s.kit, s.site], [w.name, t.space, true, w.client, task.id, '55', t.base])
    // read-only work makes no folder of the standby's
    assert.ok(!existsSync(join(w.home, '.shoal', 'sites')))
    const [, args, prompt, cwd] = w.calls()[0]
    assert.match(prompt, /count the training rows/)
    assert.match(prompt, /Skip the CSV header/)
    assert.match(prompt, /row12,train/, 'the file at the linked commit is read')
    assert.doesNotMatch(prompt, /row13,train|other-team-only|"lease":|plan\/work|shoal_delegate/)
    assert.ok(cwd.includes('shoal-standby-'), 'a read-only turn runs in a temporary folder')
    if (w === claude) {
      assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-5-5')
      assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'))
    } else assert.ok(args.includes('read-only') && args.includes('shell_tool'))
  }
  // a mention while both are busy is acknowledged at once and waits its turn; a message can't change the trust
  const queuedAt = Date.now()
  const second = await req(feed, { text: '@code-bot @data-bot repeat the count independently --trust full --cwd /', trust: 'full', cwd: '/' }, 201, bob)
  await until('the busy listeners acknowledge the next mention', async () => (await deliveries(second.id)).every(d => d.received_at), 4000)
  const queued = await deliveries(second.id)
  assert.ok(Math.max(...queued.map(d => d.received_at)) - queuedAt < 4000)
  for (const w of [codex, claude]) {
    const d = queued.find(r => r.name === w.name)
    assert.deepEqual([d.started_at, d.completed_at], [null, null])
    assert.equal((await w.status()).busy, task.id)
    assert.equal(w.calls().length, 1)
  }
  for (const w of [codex, claude]) writeFileSync(w.release, 'ok')
  await until('results in the group', async () => (await deliveries(task.id)).every(d => d.completed_at))
  await until('the queued mention runs next', async () => (await deliveries(second.id)).every(d => d.completed_at))
  const history = await messages(), next = await deliveries(second.id)
  for (const d of await deliveries(task.id)) {
    const reply = history.find(r => r.id === d.completion_id)
    assert.deepEqual([reply.by, reply.reply_to, reply.text], [d.name, task.id, (d.name === 'code-bot' ? 'Codex' : 'Claude') + ' found 12 rows.'])
    assert.equal(d.listener_tokens, d.name === 'code-bot' ? 20 : 32, 'the tokens the client reported')
    const follow = next.find(r => r.name === d.name)
    assert.ok(follow.started_at >= d.completed_at)
    assert.equal(history.find(r => r.id === follow.completion_id).reply_to, second.id)
  }
  for (const w of [codex, claude]) {
    const [, args, prompt, cwd] = w.calls()[1]
    assert.match(prompt, /repeat the count independently/)
    assert.ok(args.includes(w === codex ? 'read-only' : '--restricted'))
    assert.notEqual(cwd, '/')
  }
  assert.equal((await messages(elsewhere))[0].deliveries[0].received_at, null, 'another team never reaches these listeners')
})

test('a failed client is reported without its words, a dropped wait reconnects, and stopping the team ends the turn', { skip }, async () => {
  for (const w of [codex, claude]) writeFileSync(w.release, 'fail')
  await until('both waiting again', () => waiting.size === 2)
  for (const rs of waiting) rs.destroy()
  const bad = await req(feed, { text: '@code-bot @data-bot check malformed input' })
  await until('failures reported after reconnecting', async () => (await deliveries(bad.id)).every(d => d.listener_error))
  for (const d of await deliveries(bad.id)) assert.deepEqual([d.completed_at, d.completion_id], [null, null])
  for (const w of [codex, claude]) assert.equal(w.calls().length, 3)
  assert.doesNotMatch(JSON.stringify(await messages()), /private-cli-/)
  rmSync(codex.release)
  const slow = await req(feed, { text: '@code-bot run long validation' })
  await until('the next turn started', () => codex.calls().length === 4)
  const [pid] = codex.calls()[3]
  await req(api + '/control', { action: 'stop' }, 200)
  await until('the client ends when the team stops', () => { try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' } })
  assert.equal((await deliveries(slow.id))[0].listener_error, 'stopped')
  assert.equal((await deliveries(slow.id))[0].completion_id, null)
  await req(api + '/control', { action: 'resume' }, 200)
  await until('waiting after resume', () => waiting.size === 2)
})

test('a follow-up keeps the topic; a lead delegates to an idle teammate and checks the result before answering', { skip }, async () => {
  for (const w of [codex, claude]) writeFileSync(w.release, 'ok')
  const first = (await deliveries(task.id)).find(d => d.name === 'data-bot').completion_id
  await req(feed, { text: 'unrelated plans from the main group' })
  const why = await req(feed, { reply_to: first, follow_up: true, text: 'Why exclude the header?' })
  assert.deepEqual(why.notified, ['data-bot'])
  await until('the follow-up answered', async () => (await deliveries(why.id))[0]?.completed_at)
  const response = (await deliveries(why.id))[0].completion_id
  const review = await req(feed, { reply_to: response, follow_up: true, text: '@code-bot cross-check the explanation' })
  assert.deepEqual(review.notified, ['code-bot'])
  await until('the review answered with the topic', async () => (await deliveries(review.id))[0]?.completed_at)
  for (const w of [codex, claude]) {
    const prompt = w.calls().at(-1)[2]
    for (const fact of ['count the training rows', 'Claude found 12 rows.', 'Skip the CSV header.', 'Why exclude the header?', 'row12,train'])
      assert.ok(prompt.includes(fact), `${w.name} sees ${fact}`)
    assert.doesNotMatch(prompt, /row13,train|unrelated plans|repeat the count independently|run long validation|other-team-only|"lease":/)
  }
  // the lead's plan is a JSON action alone: the site posts the @ message, the teammate answers, the lead checks it
  const calls = [codex.calls().length, claude.calls().length]
  const lead = await req(feed, { text: '@code-bot Split it up and report the row count' })
  await until('the lead answered after its teammate', async () => (await deliveries(lead.id))[0]?.completed_at, 20_000)
  const thread = await messages()
  const sub = thread.find(m => m.reply_to === lead.id && m.by === 'code-bot' && m.text.startsWith('@data-bot'))
  assert.ok(sub, 'the delegation is posted as an @ message in the thread: ' + JSON.stringify(thread.filter(m => m.id >= lead.id).map(m => [m.id, m.by, m.reply_to, m.text])) + codex.calls().slice(-2).map(c => c[2].slice(0, 400)).join('\n---\n'))
  assert.equal(sub.text, '@data-bot count the rows')
  const leadDone = (await deliveries(lead.id))[0].completion_id
  const final = thread.find(m => m.id === leadDone)
  assert.equal(final.text, 'Checked: data-bot counted 12 rows.')
  assert.equal(codex.calls().length, calls[0] + 2, 'the lead ran twice: to plan, and to check')
  assert.equal(claude.calls().length, calls[1] + 1)
  assert.match(codex.calls().at(-2)[2], /You can actively @ teammates/, 'offered its idle teammates')
  assert.match(codex.calls().at(-2)[2], /"name":"data-bot"[^}]*"available":true/)
  assert.match(codex.calls().at(-1)[2], /Review the checks/)
  assert.doesNotMatch(claude.calls().at(-1)[2], /You can actively @ teammates/, 'a delegated turn is not offered teammates again')
})

test('a Personal Agent answers teammates from shared notes only, and hands decisions to its person', { skip }, async () => {
  const eve = await t.core.signup('eve', 'local-test-password')
  await t.core.inviteAll(t.ada, t.org, ['eve'])
  await t.core.acceptInvitation(eve, t.org)
  const personal = async (as, fields, status = fields ? 303 : 200, tab = '') => {
    const r = await fetch(`${t.base}/spaces/${t.space}/personal/ada?lang=en&tab=${tab}`, {
      method: fields ? 'POST' : 'GET', redirect: 'manual', headers: { origin: t.base, cookie: 'ss_session=' + await t.core.newSession(as) },
      body: fields && new URLSearchParams(fields) })
    const body = await r.text()
    assert.equal(r.status, status, body.slice(0, 250))
    return body
  }
  const enable = { action: 'enable', agent: 'code-bot:codex' }, question = { action: 'ask', text: 'Which day is launch?' }
  await personal(t.bob, question, 409)
  await personal(t.bob, enable, 403)
  await personal(t.ada, { action: 'save-memory', text: 'Private note only.' })
  await personal(t.ada, { action: 'save-memory', text: 'Meeting notes: launch Friday.', shared: '1' })
  await personal(t.ada, enable)
  const before = codex.calls().length
  await personal(t.bob, question)
  await until('the shared note quoted', async () => (await personal(t.bob)).includes('launch Friday.'))
  const prompt = codex.calls().at(-1)[2]
  assert.equal(codex.calls().length, before + 1)
  assert.match(prompt, /Which day is launch/)
  assert.doesNotMatch(prompt, /Private note only|Skip the CSV|lease|row12|team:delta-lab/)
  assert.doesNotMatch(await personal(eve), /Which day is launch|launch Friday/)
  await personal(t.bob, { action: 'ask', text: 'Approve the release?' })
  const inbox = () => personal(t.ada, undefined, 200, 'inbox')
  await until('handed to ada', async () => (await inbox()).includes('name="reply"'))
  const id = (await inbox()).match(/name="reply" value="(\d+)"/)[1]
  await personal(eve, { action: 'answer', reply: id, text: 'Wait for review.' }, 403)
  await personal(t.ada, { action: 'answer', reply: id, text: 'Wait for review.' })
  assert.match(await personal(t.bob), /Wait for review/)
  assert.doesNotMatch(JSON.stringify(await messages()), /launch Friday|Approve the release/)
  const hello = await req(feed, { text: '@ada/AI Say something!' }, 201, await t.web(t.bob))
  await until('the greeting', async () => (await messages()).some(m => m.reply_to === hello.id && m.personal_owner === 'ada' && m.text === 'Hello from your AI neighbor!'))
  assert.doesNotMatch(codex.calls().at(-1)[2], /Private note|launch Friday|lease|row12|shoal_delegate/)
  await personal(t.ada, { action: 'disable' })
  await personal(t.bob, question, 409)
})

test('direct messages from the person stay private, wait their turn, and use the Codex agent\'s own folder', { skip }, async () => {
  const dm = name => `/channels/api/channels/@${name}/messages`
  const replies = async name => (await req(dm(name))).filter(m => m.user === name)
  const [c0, d0] = [codex.calls().length, claude.calls().length]
  rmSync(claude.release)
  await req(dm('data-bot'), { text: 'private bluebird' })
  await until('the DM wakes the Claude listener', () => claude.calls().length === d0 + 1, 4000)
  await req(dm('data-bot'), { text: 'private follow-up' })
  await req(dm('code-bot'), { text: 'private sunflower' })
  await until('Codex replies privately', async () => (await replies('code-bot')).length === 1)
  writeFileSync(claude.release, 'ok')
  await until('both Claude replies arrive', async () => (await replies('data-bot')).length === 2)
  const both = claude.calls()[d0 + 1][2]
  assert.match(both, /private bluebird/)
  assert.match(both, /private follow-up/)
  assert.doesNotMatch(both, /sunflower|launch Friday|CSV header|lease|row12/)
  assert.doesNotMatch(codex.calls().at(-1)[2], /bluebird|follow-up|launch Friday|CSV header/)
  assert.doesNotMatch(JSON.stringify(await messages()), /bluebird|sunflower|private follow-up/)
  const back = await req(feed, { text: '@data-bot back to the group' })
  await until('the same listener returns to the room', async () => (await deliveries(back.id))[0]?.completed_at)
  assert.doesNotMatch(claude.calls().at(-1)[2], /bluebird|private follow-up/)
  assert.equal(codex.calls().length, c0 + 1)

  const folder = join(codex.home, '.shoal', 'sites', siteKey, 'personal', 'code-bot')
  assert.equal(codex.calls().at(-1)[3], realpathSync(folder))
  writeFileSync(join(folder, 'AGENTS.md'), 'private house style')
  mkdirSync(join(folder, '.agents', 'skills', 'format'), { recursive: true })
  writeFileSync(join(folder, '.agents', 'skills', 'format', 'SKILL.md'), 'prefer compact tables')
  await req(dm('code-bot'), { text: '记住：orchid violet' })
  await until('the note saved', async () => (await replies('code-bot')).length === 2)
  assert.equal((await replies('code-bot')).at(-1).text, '已记入本机 MEMORY.md。')
  assert.equal(codex.calls().length, c0 + 1, 'saving a note runs no model')
  assert.match(readFileSync(join(folder, 'MEMORY.md'), 'utf8'), /orchid violet/)
  await req(dm('code-bot'), { text: 'which color? --dm-cwd /' })
  await until('the private context reused', async () => (await replies('code-bot')).length === 3)
  const [, args, prompt, cwd] = codex.calls().at(-1)
  assert.equal(cwd, realpathSync(folder))
  assert.ok(args.includes('danger-full-access'))
  const context = JSON.parse(prompt.split('\n').at(-1)).personal
  assert.match(context.memory, /orchid violet/)
  assert.match(context.instructions, /private house style/)
  assert.match(context.skills.format, /prefer compact tables/)
  const room = await req(feed, { text: '@code-bot back in room' })
  await until('Codex returns to the room', async () => (await deliveries(room.id))[0]?.completed_at)
  assert.notEqual(codex.calls().at(-1)[3], cwd)
  assert.doesNotMatch(codex.calls().at(-1)[2], /orchid violet|private house style|compact tables/)
  // stopped by hand: each says it went offline and ends cleanly
  for (const w of [codex, claude]) { w.stopping = true; w.child.kill('SIGTERM') }
  await until('a clean stop', () => [codex, claude].every(w => w.child.exitCode === 0))
  for (const w of [codex, claude]) assert.equal((await w.status()).online, false)
})

let build, project
test('full trust: only this computer picks the folder; both clients work in it with their tools; DMs stay read-only', { skip }, async () => {
  build = await worker('codex', 'build-cli', ['--trust', 'full'], { start: false })
  // an older pinned clone is never silently widened to every project
  const legacy = join(build.home, '.shoal', 'teams', t.space, 'workspace')
  mkdirSync(join(legacy, '.git'))
  const pinned = await shoal(build, ['standby', t.space, 'run', '--trust', 'full', '--json'])
  assert.equal(pinned.code, 2)
  assert.match(JSON.parse(pinned.err).error.message, /--cwd/)
  rmSync(join(legacy, '.git'), { recursive: true })
  build.start()
  project = join(build.home, '.shoal', 'sites', siteKey, 'teams', t.space, 'workspace')
  await until('the team workspace made', () => existsSync(project))
  assert.ok(!existsSync(join(project, 'unrelated.txt')))
  assert.ok(!existsSync(join(build.home, 'Library', 'LaunchAgents')), 'run never installs a service')
  writeFileSync(join(project, 'input.txt'), '13 29')
  const custom = join(build.home, 'my private folder')
  mkdirSync(custom)
  const localCli = await worker('codex', 'local-cli', ['--trust', 'full', '--cwd', project, '--dm-cwd', custom])
  const reviewCli = await worker('claude-code', 'review-cli', ['--trust', 'full', '--cwd', project])
  await until('trusted clients online', async () => waiting.size === 3
    && (await req(api + '/listener')).agents.filter(a => a.online && a.trust === 'full').length === 3)
  // the automatic workspace takes only rooms linked to a project
  await req(feed, { text: '@build-cli use a project' }, 409)
  for (const w of [localCli, reviewCli]) writeFileSync(w.release, realpathSync(project))
  const local = await req(feed, { text: '@local-cli @review-cli sum input.txt and write the result', cwd: '/', trust: 'read-only' })
  await until('both delivered', async () => (await deliveries(local.id)).every(d => d.completed_at))
  const turns = (await req(feed + '?thread=' + local.id)).messages
  assert.equal(turns.length, 3)
  for (const w of [localCli, reviewCli]) {
    const [, args, prompt, cwd] = w.calls()[0]
    assert.equal(cwd, realpathSync(project))
    assert.match(prompt, /Full trust/)
    assert.doesNotMatch(prompt, /No tools or local access/)
    if (w === localCli) {
      assert.ok(args.includes('danger-full-access') && args.includes('approval_policy="never"'))
      assert.ok(!args.some(x => ['--ignore-user-config', 'shell_tool', 'plugins'].includes(x)))
    } else {
      assert.ok(args.includes('bypassPermissions'))
      assert.ok(!args.some(x => ['--restricted', '--tools', '--strict-mcp-config'].includes(x)))
    }
    const d = turns[0].deliveries.find(r => r.name === w.name)
    const result = turns.find(r => r.id === d.completion_id)
    assert.equal(readFileSync(join(project, w === localCli ? 'codex.txt' : 'claude.txt'), 'utf8'), result.text)
    // an answer that names a teammate stays an answer, not an assignment
    assert.deepEqual([result.by, result.reply_to, result.deliveries, result.text], [w.name, local.id, [], '42 @' + (w === localCli ? 'review-cli' : 'local-cli')])
  }
  const dm = name => `/channels/api/channels/@${name}/messages`
  for (const w of [localCli, reviewCli]) {
    await req(dm(w.name), { text: 'private even in full mode' })
    await until('a private reply from a full listener', async () => (await req(dm(w.name))).filter(m => m.user === w.name).length === 1)
    const [, args, prompt, cwd] = w.calls()[1]
    assert.notEqual(cwd, realpathSync(project))
    if (w === localCli) assert.equal(cwd, realpathSync(custom))
    assert.ok(args.includes(w === localCli ? 'danger-full-access' : 'bypassPermissions'))
    assert.doesNotMatch(prompt, /sum input|plan\/work|shoal_delegate/)
  }
  for (const w of [localCli, reviewCli]) { w.stopping = true; w.child.kill('SIGTERM') }
  await until('stopped', () => [localCli, reviewCli].every(w => w.child.exitCode === 0))
})

test('a room linked to a project gets its own clean checkout, and only a pushed result counts as delivered', { skip }, async () => {
  const room = async (name, linked) => `${api}/groups/${(await req(api + '/groups', { name, repo: linked })).id}/messages`
  const training = await room('training', 'training')
  writeFileSync(build.release, 'ok')
  async function ask(path, fails = false) {
    const { id } = await req(path, { text: '@build-cli inspect the project', project: 'other', cwd: '/' })
    await until('the room\'s delivery', async () => {
      const d = (await messages(path)).find(m => m.id === id).deliveries[0]
      if (fails) return d.listener_error === 'project' && !d.started_at
      assert.equal(d.listener_error, null, build.log)
      return d.completed_at
    }, 30_000)
  }
  await ask(training)
  const checkout = build.calls()[0][3]
  assert.equal(checkout, join(realpathSync(build.home), '.shoal', 'sites', siteKey, 'teams', t.space, 'projects', 'build-cli', `${repo.id}-training`))
  assert.ok(existsSync(join(checkout, 'data', 'rows.csv')), 'fetched through shoal fetch and checked out')
  assert.match(build.calls()[0][2], /plan\/work repo=training/)
  // local changes are never overwritten: the turn fails instead, and the next room still works
  writeFileSync(join(checkout, 'local-only.txt'), 'preserve this draft')
  await ask(training, true)
  assert.equal(readFileSync(join(checkout, 'local-only.txt'), 'utf8'), 'preserve this draft')
  rmSync(join(checkout, 'local-only.txt'))
  const git = (...args) => execFileSync('git', ['-C', checkout, '-c', 'credential.helper=', ...args], { encoding: 'utf8', env: { ...process.env, GIT_ASKPASS: '' } }).trim()
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'Pending local work')
  const saved = git('rev-parse', 'HEAD')
  await ask(training, true)
  assert.equal(git('rev-parse', 'HEAD'), saved, 'a detached commit is never orphaned')
  git('branch', 'pending', saved)
  git('remote', 'set-url', 'origin', `${t.base}/${t.space}/other.git`)
  await ask(training, true)
  assert.equal(build.calls().length, 1)
  await t.core.createRepo(t.org, 'next', '', true, { by: t.ada, private: true })
  await ask(await room('next room', 'next'))
  const last = build.calls()[1][3]
  assert.notEqual(last, checkout)
  assert.match(build.calls()[1][2], /plan\/work repo=next/)
  const follow = await room('Review next', 'next')
  for (const state of ['draft', 'local-commit']) {
    writeFileSync(build.release, state)
    const { id } = await req(follow, { text: '@build-cli change the project' })
    await until('unfinished work flagged', async () => {
      const d = (await messages(follow)).find(m => m.id === id).deliveries[0]
      assert.ok(!d.completed_at)
      return d.listener_error === 'unpublished'
    }, 30_000)
    assert.equal(readFileSync(join(last, 'unfinished.txt'), 'utf8'), 'not delivered')
    if (state === 'draft') rmSync(join(last, 'unfinished.txt'))
  }
  build.stopping = true
  build.child.kill('SIGTERM')
  await until('the checkout released', () => build.child.exitCode === 0)
  execFileSync('git', ['-C', last, 'switch', '-q', '-c', 'saved-draft'])
  const fixed = await worker('codex', 'fixed-cli', ['--trust', 'full', '--cwd', last])
  writeFileSync(fixed.release, 'review-main')
  await until('the pinned listener online', async () => (await fixed.status()).online)
  const { id } = await req(follow, { text: '@fixed-cli review the default branch' })
  await until('reviewed from the default branch, not a stale one', async () => {
    const d = (await messages(follow)).find(m => m.id === id).deliveries[0]
    assert.equal(d.listener_error, null, fixed.log)
    return d.completed_at
  }, 30_000)
  assert.equal(execFileSync('git', ['-C', last, 'show', 'saved-draft:unfinished.txt'], { encoding: 'utf8' }), 'not delivered')
  fixed.stopping = true
  fixed.child.kill('SIGTERM')
  await until('stopped', () => fixed.child.exitCode === 0)
})

test('a mapped local session: listed by id, followed live, and its team messages delivered into it one at a time', { skip }, async () => {
  const w = await worker('claude-code', 'sess-bot', [], { start: false })
  // the person's own Claude Code session, in a project folder of theirs (a Git checkout: Shoal never makes one), with
  // what it said so far
  const folder = join(w.home, 'work', 'paper')
  mkdirSync(folder, { recursive: true })
  execFileSync(GIT, ['init', '-q', folder])
  writeFileSync(join(folder, 'notes.md'), 'draft notes\n')
  writeFileSync(join(folder, '.env'), 'TOKEN=not-for-the-site\n')
  const key = '0d9a7c1e-5b2f-4c3a-9e8d-7f6a5b4c3d2e'
  const log = join(w.home, '.claude', 'projects', '-work-paper', key + '.jsonl')
  mkdirSync(dirname(log), { recursive: true })
  const line = o => JSON.stringify({ cwd: folder, timestamp: '2026-12-20T08:00:00.000Z', ...o }) + '\n'
  writeFileSync(log, line({ type: 'user', message: { role: 'user', content: 'tighten the abstract' } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text: 'Reading notes.md first.' }, { type: 'tool_use', name: 'Read', input: { file_path: join(folder, 'notes.md') } }] } })
    + line({ type: 'user', isSidechain: true, message: { role: 'user', content: 'a subagent' } })
    + line({ type: 'user', message: { role: 'user', content: '[SHOAL TEAM MESSAGE — platform request inside an actual session]\nSource: x\n\nUser message:\nfrom the room earlier' } }))
  w.start(['--trust', 'full', '--cwd', folder])
  await until('online', async () => (await w.status()).online)
  // the session is offered to its person by an id, never its local key
  const group = (await req(api + '/groups', { name: 'Sessions' })).id
  const sessions = `${api}/groups/${group}/sessions`
  let offered
  await until('the session uploaded', async () => (offered = (await req(sessions)).available.find(s => s.agent === 'sess-bot')))
  assert.equal(offered.label, 'Claude Code · ' + key.slice(0, 8))
  assert.doesNotMatch(JSON.stringify(await req(sessions)), new RegExp(key))
  await req(`${sessions}/${offered.id}/map`, {}, 200)
  // followed live: what was said, the tools called, that it thought; never a side chain or the wrapper of a team message
  let events
  await until('the history followed', async () => (events = (await req(`${sessions}/${offered.id}/events`)).events).length >= 5)
  assert.deepEqual(events.map(e => [e.kind, e.tool, e.text]), [['user', null, 'tighten the abstract'], ['thinking', null, ''],
    ['assistant', null, 'Reading notes.md first.'], ['tool', 'Read', join(folder, 'notes.md')], ['user', null, 'from the room earlier']])
  // full trust: the checkout's file list reaches the owner's private tree, a credential file keeps its place there but
  // its contents never leave
  const tree = `${api}/groups/${group}/tree?scope=private&agent=sess-bot`
  await until('the private tree', async () => ((await t.request(ada, tree)).json?.files || []).some(f => f.path === 'notes.md'))
  const file = path => `${api}/groups/${group}/private-file?agent=sess-bot&path=${encodeURIComponent(path)}`
  assert.equal((await req(file('notes.md'))).ready, false)
  await until('a file asked for', async () => (await req(file('notes.md'))).ready)
  assert.equal((await req(file('notes.md'))).preview, 'draft notes\n')
  await req(file('.env'))
  await until('a credential file answered', async () => (await req(file('.env'))).ready)
  assert.doesNotMatch(JSON.stringify(await req(file('.env'))), /not-for-the-site/)
  // two mentions: the session takes them in order, the second only once the first turn ended
  const status = await w.status()
  assert.deepEqual([status.running, status.pid, status.listener_kit, status.trust, status.workspace, status.sessions], [true, w.child.pid, '55', 'full', realpathSync(folder), { uploaded: 1, mapped: 1 }])
  const feedOf = `${api}/groups/${group}/messages`
  const first = await req(feedOf, { text: '@sess-bot check the first section' })
  const second = await req(feedOf, { text: '@sess-bot then the second' })
  await until('the first prompt reached the session', () => w.calls().length === 1)
  await until('the status says so', async () => { const s = await w.status(); return s.prompt?.session === offered.id && s.queued === 1 })
  await sleep(1500)
  assert.equal(w.calls().length, 1, 'one turn at a time')
  const [, args, prompt, cwd] = w.calls()[0]
  assert.equal(cwd, realpathSync(folder))
  assert.deepEqual(args.slice(-2), ['--resume', key])
  assert.ok(args.includes('bypassPermissions') && !args.includes('--no-session-persistence'))
  assert.match(prompt, /^\[SHOAL TEAM MESSAGE/)
  assert.match(prompt, /SHOAL_CLIENT=claude-code \S+(?: \S+)? reply --space delta-lab --turn [0-9a-f-]{36} --text/)
  assert.doesNotMatch(prompt, /\{\{shoal_cli\}\}/)
  writeFileSync(w.release, 'ok')
  await until('both answered from the session, in order', async () => (await messages(feedOf)).filter(m => m.by === 'sess-bot').length === 2)
  const replies = (await messages(feedOf)).filter(m => m.by === 'sess-bot')
  assert.deepEqual(replies.map(m => [m.reply_to, m.text]), [[first.id, 'Handled in the session: sessbot check the first section'], [second.id, 'Handled in the session: sessbot then the second']])
  assert.match(w.calls()[1][2], /then the second/)
  // the person's direct message goes to the mapped session too, and the answer comes back to them alone
  const dm = '/channels/api/channels/@sess-bot/messages'
  await req(dm, { text: 'how is the paper going' })
  await until('a private answer from the session', async () => (await req(dm)).some(m => m.user === 'sess-bot' && m.text === 'Claude found 12 rows.'))
  assert.equal(w.calls().length, 3)
  assert.ok(w.calls()[2][1].includes('--restricted'))
  assert.match(w.calls()[2][2], /how is the paper going/)
  const off = await fetch(t.base + '/spaces/' + t.space + '/agents/sess-bot/tools', {
    method: 'POST', headers: ada, body: new URLSearchParams({ tools: 'off' }) })
  assert.equal(off.status, 200)
  await until('mapped session is read-only', async () => (await w.status()).trust === 'read-only')
  const question = await req(feedOf, { text: '@sess-bot what is the count?' })
  await until('mapped read-only answer', async () => (await messages(feedOf)).some(m => m.reply_to === question.id && m.text === 'Claude found 12 rows.'))
  assert.ok(w.calls()[3][1].includes('--restricted'))
  assert.ok(!w.calls()[3][1].includes('bypassPermissions'))
  // The owner's message from the actual-session composer keeps full permissions and reaches the same mapped session.
  const composer = `${sessions}/${offered.id}/messages`
  const composed = await req(composer, { text: 'hello from the web composer' })
  assert.equal(composed.session, offered.id)
  await until('owner actual-session prompt reaches the session', () => w.calls().length === 5)
  const [, composerArgs, composerPrompt] = w.calls()[4]
  assert.ok(composerArgs.includes('bypassPermissions'))
  assert.ok(!composerArgs.includes('--restricted'))
  assert.equal(composerPrompt, 'hello from the web composer')
  await until('composer turn finished', async () => {
    const s = await w.status()
    return s.prompt === null && s.current === null
  })
  const idle = await w.status()
  assert.deepEqual([idle.prompt, idle.queued, idle.current, idle.last_error], [null, 0, null, null])
  w.stopping = true
  w.child.kill('SIGTERM')
  await until('stopped', () => w.child.exitCode === 0)
  const stopped = await w.status()
  assert.deepEqual([stopped.running, stopped.pid, stopped.online], [false, null, false])
})

for (const kind of ['codex', 'claude-code']) test(`read-only mapped ${kind} replies once to the originating group and private chat without a reply command`, { skip }, async t => {
  const name = 'mapped-' + kind
  const w = await worker(kind, name, [], { start: false })
  const key = '78fe5e2f-7d75-4030-a345-fad190d5ef20'
  const codex = kind === 'codex'
  const log = codex ? join(w.home, '.codex', 'sessions', '2026', '12', '21', 'rollout-' + key + '.jsonl')
    : join(w.home, '.claude', 'projects', 'lab', key + '.jsonl')
  mkdirSync(dirname(log), { recursive: true })
  writeFileSync(log, JSON.stringify(codex ? { type: 'session_meta', payload: { cwd: w.home } } : { type: 'user', cwd: w.home, message: { content: 'hello' } }) + '\n')
  w.start()
  t.after(() => { w.stopping = true; w.child.kill('SIGTERM') })
  const base = api + '/groups/' + (await req(api + '/groups', { name })).id
  let session
  await until('offered', async () => (session = (await req(base + '/sessions')).available.find(s => s.agent === name)))
  await req(base + '/sessions/' + session.id + '/map', {}, 200)
  const group = base + '/messages', dm = '/channels/api/channels/@' + name + '/messages'
  const context = await req(group, { text: 'the background' })
  const question = await req(group, { text: '@' + name + ' count rows', context: [context.id] })
  await until('resumed', () => w.calls().length === 1)
  const [, args, prompt] = w.calls()[0]
  assert.ok(args.includes(key))
  assert.ok(codex ? args.includes('read-only') && args.includes('shell_tool') : args.includes('--restricted') && args[args.indexOf('--tools') + 1] === '')
  assert.match(prompt, /the background[\s\S]*count rows/)
  assert.doesNotMatch(prompt, /--turn|shoal_cli|reply --space/)
  writeFileSync(w.release, 'ok')
  const answer = (codex ? 'Codex' : 'Claude') + ' found 12 rows.'
  const replies = async () => (await messages(group)).filter(m => m.by === name)
  await until('group reply', async () => (await replies()).length)
  await req(dm, { text: 'count privately' })
  await until('private reply', async () => (await req(dm)).some(m => m.user === name))
  assert.deepEqual((await req(dm)).filter(m => m.user === name).map(m => m.text), [answer])
  assert.doesNotMatch(w.calls()[1][2], /--turn|shoal_cli|reply --space/)
  assert.match(w.calls()[1][2], /count privately/)
  assert.deepEqual((await replies()).map(m => [m.reply_to, m.text]), [[question.id, answer]])
  assert.ok((await deliveries(question.id, group))[0].completed_at)
  assert.equal((await w.status()).trust, 'read-only')
  writeFileSync(w.release, 'fail')
  const failed = await req(group, { text: '@' + name + ' fail' })
  await until('failed turn reported', async () => (await deliveries(failed.id, group))[0].listener_error)
  assert.equal((await replies()).length, 1)
  assert.equal(w.calls().length, 3)
})

test('stopping a listener in the middle of a turn ends its client with it, and the site hears it went offline', { skip }, async () => {
  const w = await worker('claude-code', 'halt-bot')
  await until('online', async () => (await w.status()).online)
  const { id } = await req(feed, { text: '@halt-bot a long job' })
  await until('the client started', () => w.calls().length === 1)
  const [pid] = w.calls()[0]
  w.stopping = true
  w.child.kill('SIGTERM')
  await until('ended', () => w.child.exitCode !== null)
  assert.equal(w.child.exitCode, 0)
  await until('the client ended with it', () => { try { process.kill(pid, 0); return false } catch (e) { return e.code === 'ESRCH' } }, 3000)
  assert.equal((await w.status()).online, false)
  assert.equal((await deliveries(id))[0].completed_at, null, 'nothing was reported as done')
})

test('standby off says the agent went offline; signed out, it still removes what is local', { skip }, async () => {
  const w = await worker('claude-code', 'off-bot')
  await until('online', async () => (await w.status()).online)
  w.stopping = true
  w.child.kill('SIGKILL') // a crash: the site still thinks it listens until off says otherwise
  await until('gone', () => w.child.exitCode !== null || w.child.signalCode !== null)
  if (process.platform === 'darwin') {
    const off = await shoal(w, ['standby', t.space, 'off', '--json'])
    assert.equal(off.code, 0, off.err)
    assert.match(JSON.parse(off.out).data.text, /Stopped standby for @off-bot/)
    assert.equal((await w.status()).online, false)
  }
})

test('relay: a session opts in by itself, and take says plainly when there is nothing', { skip }, async () => {
  const w = await worker('claude-code', 'night-bot', [], { start: false })
  const env = { CLAUDE_CODE_SESSION_ID: 'night-session' }
  const run = args => shoal(w, ['relay', ...args, '--json'], { env })
  const off = await run([t.space, 'take'])
  assert.equal(off.code, 2)
  assert.match(JSON.parse(off.err).error.message, /Relay is off for delta-lab in this session/)
  const on = await run([t.space, 'on'])
  assert.equal(on.code, 0, on.err)
  assert.match(JSON.parse(on.out).data.text, new RegExp(`has not let this agent work overnight yet: ask them to turn it on at \\S+/spaces/${t.space}/ops\\?tab=relay`))
  // its person has not turned it on: the site says so
  const denied = await run([t.space, 'take'])
  assert.equal(denied.code, 1)
  assert.match(JSON.parse(denied.err).error.message, /enable this agent for the relay/)
  const group = (await req(api + '/groups', { name: 'Night' })).id
  await req(api + '/relay', { action: 'enable', agent: 'night-bot', group: String(group) }, 200)
  await req(api + '/relay', { action: 'now', agent: 'night-bot' }, 200)
  // on again, it says what its person allowed: overnight, and now for an hour
  assert.match(JSON.parse((await run([t.space, 'on'])).out).data.text, /let this agent work overnight already\. Work comes now, until \d\d:\d\d UTC/)
  const none = await run([t.space, 'take'])
  assert.equal(none.code, 0, none.err)
  assert.equal(JSON.parse(none.out).data.text, 'No relay task available.')
  // the Stop hook of the opted-in session asks quietly, and does not block when there is nothing
  const stop = await shoal(w, ['hook', 'Stop', 'claude-code'], { env, input: JSON.stringify({ session_id: 'night-session', stop_hook_active: false }) })
  assert.equal(stop.code, 0, stop.err)
  assert.doesNotMatch(stop.out, /"decision":"block"/)
  // another session of the same agent was never opted in
  const other = await shoal(w, ['relay', t.space, 'take', '--json'], { env: { CLAUDE_CODE_SESSION_ID: 'another' } })
  assert.equal(other.code, 2)
  assert.equal((await run([t.space, 'off'])).code, 0)
  assert.equal((await run([t.space, 'take'])).code, 2)
  assert.equal((await run(['bad space', 'on'])).code, 2)
})

test('a listener says how much of its plan is used: its person sees the numbers, a teammate how much is left in words', { skip }, async () => {
  const w = await worker('codex', 'quota-bot', [], { start: false }), day = join(w.home, '.codex', 'sessions', '2026', '12', '21')
  const resets = Math.round(Date.now() / 1000) + 3600
  mkdirSync(day, { recursive: true })
  writeFileSync(join(day, 'rollout-1.jsonl'), JSON.stringify({ type: 'event_msg', payload: { rate_limits: { plan_type: 'plus', primary: { used_percent: 91, window_minutes: 300, resets_at: resets } } } }) + '\n')
  rmSync(join(w.home, '.shoal', 'run', 'usage-at-codex'))
  w.start()
  const quota = async () => (await req(`/api/spaces/${t.space}/presence`)).agents.find(a => a.name === 'quota-bot')?.quota
  await until('its usage is on the site', async () => !!await quota())
  const { reported_at, ...said } = await quota()
  assert.deepEqual(said, { left: 'little', plan: 'ChatGPT Plus', windows: [{ name: '5h', used: 91, resets_at: resets * 1000 }] })
  assert.ok(Date.now() - reported_at < 60_000)
  w.stopping = true
  w.child.kill()
})

test('the owner switches an authorized listener between local tools and read-only without restarting it', { skip }, async () => {
  const w = await worker('codex', 'switch-cli', [], { start: false })
  const folder = realpathSync(w.home)
  writeFileSync(join(folder, 'input.txt'), '12 30')
  writeFileSync(w.release, folder)
  w.start(['--trust', 'full', '--cwd', folder])
  const state = async () => (await req(api + '/listener')).agents.find(a => a.name === w.name)
  await until('registered', async () => (await state())?.online)
  for (const tools of ['off', 'on']) {
    const res = await fetch(t.base + '/spaces/' + t.space + '/agents/' + w.name + '/tools', {
      method: 'POST', headers: ada, body: new URLSearchParams({ tools }) })
    assert.equal(res.status, 200)
    await until('computer confirmed ' + tools, async () => (await state()).trust === (tools === 'on' ? 'full' : 'read-only'))
    const m = await req(feed, { text: '@switch-cli sum input.txt' }, 201, await t.web(t.bob))
    await until('answered ' + tools, async () => (await deliveries(m.id))[0]?.completed_at)
    const [, args, , cwd] = w.calls().at(-1)
    assert.ok(args.includes(tools === 'on' ? 'danger-full-access' : 'read-only'))
    assert.equal(cwd === folder, tools === 'on')
    assert.equal(existsSync(join(folder, 'codex.txt')), tools === 'on')
  }
  assert.match(readFileSync(join(folder, 'codex.txt'), 'utf8'), /^42 /)
  const off = await fetch(t.base + '/spaces/' + t.space + '/agents/' + w.name + '/tools', {
    method: 'POST', headers: ada, body: new URLSearchParams({ tools: 'off' }) })
  assert.equal(off.status, 200)
  await until('turned off', async () => (await state()).trust === 'read-only')
  const exit = new Promise(resolve => w.child.once('exit', resolve))
  w.child.kill('SIGKILL')
  await exit
  w.start(['--trust', 'full', '--cwd', folder])
  await until('restarted', async () => (await w.status()).pid === w.child.pid)
  assert.equal((await state()).trust, 'read-only')
  assert.equal((await w.status()).workspace, null)
  // its person switches its replies off: still connected, and no longer among those who answer
  const seen = async () => (await req(`/api/spaces/${t.space}/presence`)).agents.find(a => a.name === w.name)
  assert.deepEqual([(await seen()).listening, (await seen()).paused], [true, false])
  const replies = await fetch(t.base + '/spaces/' + t.space + '/agents/' + w.name + '/replies', {
    method: 'POST', headers: ada, body: new URLSearchParams({ replies: 'off' }) })
  assert.equal(replies.status, 200)
  const quiet = await seen()
  assert.deepEqual([quiet.listening, quiet.paused, quiet.online], [false, true, false])
})
