// What a session used (meter.js): read from Claude Code's and Codex's own logs the way the site's kit reads them, and
// told to the site as numbers alone; when a turn ends (a hook), after a command (its quiet meter), and by a sweep of
// what was never counted. A home folder and a site of this test's own.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const CLI = new URL('../bin/shoal.js', import.meta.url).pathname
// the site's own kit: in the site's checkout beside cli/, or in the one SHOAL_SITE_REPO names (the shoal repository)
const KIT = [process.env.SHOAL_SITE_REPO && join(process.env.SHOAL_SITE_REPO, 'public', 'shoal.py'), new URL('../../public/shoal.py', import.meta.url).pathname].find(p => p && existsSync(p))
const homes = []
after(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }) })

const T = Date.parse('2026-12-19T08:00:00Z')
const ts = s => new Date(T + s * 1000).toISOString()
const jsonl = rows => rows.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n'
const reply = (id, model, s, usage, more = {}) => ({ type: 'assistant', timestamp: ts(s), requestId: `req-${id}`, message: { id, model, usage }, ...more })

/** A Claude Code session that resumed after its client counted it: its own count, a reply twice over (two content
 * blocks), a reply after, a subagent's, and the client's own line, which used no model. */
function claudeLog(dir, session) {
  mkdirSync(join(dir, session, 'subagents'), { recursive: true })
  const f = join(dir, `${session}.jsonl`)
  writeFileSync(f, jsonl([
    { type: 'user', timestamp: ts(0) },
    reply('m1', 'claude-opus-5-5', 1, { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 }),
    reply('m1', 'claude-opus-5-5', 1, { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 }),
    { type: 'cost-state', startTime: 'p1', modelUsage: { 'claude-opus-5-5': { inputTokens: 12, outputTokens: 120, cacheReadInputTokens: 1000, cacheCreationInputTokens: 50, thinkingTokens: 5, costUSD: 0.5 } } },
    { type: 'user', timestamp: ts(10) },
    reply('m2', 'claude-opus-5-5', 20, { input_tokens: 1, output_tokens: 20 }),
    reply('m9', '<synthetic>', 21, { input_tokens: 0, output_tokens: 0 }),
    'not json',
  ]))
  writeFileSync(join(dir, session, 'subagents', 'agent-a.jsonl'), jsonl([reply('m3', 'claude-haiku-5-5', 15, { input_tokens: 5, output_tokens: 7 })]))
  return f
}

/** A Codex thread that went on from earlier files: one response here, the thread's whole count beside it. */
function codexLog(dir, session) {
  mkdirSync(dir, { recursive: true })
  const f = join(dir, `rollout-2026-12-19T08-00-00-${session}.jsonl`)
  writeFileSync(f, jsonl([
    { type: 'turn_context', timestamp: ts(0), payload: { turn_id: 't1', model: 'gpt-5.5' } },
    { type: 'token_usage_record', timestamp: ts(30), payload: { turn_id: 't1', response_id: 'r1', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 30, reasoning_output_tokens: 10 },
      thread_token_usage: { input_tokens: 300, cached_input_tokens: 40, output_tokens: 30, reasoning_output_tokens: 10 } } },
    { type: 'event_msg', timestamp: ts(31), payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 130 }, last_token_usage: { input_tokens: 100 } } } },
  ]))
  return f
}

/** A computer signed in to a site, with Claude Code and Codex agents, and its own home. */
function computer(site) {
  const h = mkdtempSync(join(tmpdir(), 'shoal-meter-'))
  homes.push(h)
  const host = new URL(site).host
  for (const d of [join(h, '.shoal', 'run'), join(h, '.config', host), join(h, 'tmp')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(h, '.shoal', 'config.json'), JSON.stringify({ site }))
  writeFileSync(join(h, '.shoal', `agent.${host}.json`), JSON.stringify({ device: 'mac', operator: 'ada', agents: { 'claude-code': 'ada-claude', codex: 'ada-codex' } }))
  for (const name of ['ada-claude', 'ada-codex']) writeFileSync(join(h, '.config', host, `${name}.json`), JSON.stringify({ token: 't' }))
  const env = { HOME: h, USERPROFILE: h, PATH: '/usr/bin:/bin', TMPDIR: join(h, 'tmp'), SHOAL_APP_DIRS: '' }
  const shoal = (args, { env: more = {}, input = '' } = {}) => new Promise(done => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: h, env: { ...env, ...more } })
    let out = '', err = ''
    p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { err += b })
    p.on('close', code => done({ code, out, err }))
    p.stdin.end(input)
  })
  const run = join(h, '.shoal', 'run'), name = s => createHash('sha256').update(s).digest('hex').slice(0, 16)
  const mark = s => writeFileSync(join(run, `${name(s)}.json`), '{}') // a session that worked on the site
  const cost = s => { try { return JSON.parse(readFileSync(join(run, `${name(s)}.cost`), 'utf8')) } catch { return null } }
  const claude = join(h, '.claude', 'projects', '-work'), codex = join(h, '.codex', 'sessions', '2026', '12', '19')
  return { home: h, shoal, mark, cost, run, name, claude, codex }
}

/** A site: every report is kept; `refuse(body)` says what to answer it instead of 200. */
async function site(t, refuse = () => null) {
  const seen = []
  const server = createServer((q, r) => {
    let b = ''
    q.on('data', c => { b += c })
    q.on('end', () => {
      const body = b ? JSON.parse(b) : null
      if (q.url === '/api/report' && body?.cost) seen.push(body)
      const no = q.url === '/api/report' && body?.cost ? refuse(body) : null
      r.statusCode = no || 200
      r.end(no ? '{"message":"no"}' : '{}')
    })
  }).listen(0, '127.0.0.1')
  await new Promise(up => server.on('listening', up))
  const down = () => new Promise(done => { server.closeAllConnections(); server.close(done) })
  t.after(down)
  return { base: `http://127.0.0.1:${server.address().port}`, seen, down }
}
const until = async (ok, ms = 15_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) if (ok()) return true; return false }

test('a Claude Code session is counted as its client counted it, with what came after and its subagents', async () => {
  const { usedClaude, costOf } = await import('../src/meter.js')
  const pc = computer('http://127.0.0.1:1')
  const cost = costOf(usedClaude(claudeLog(pc.claude, 'c-1')))
  // the larger of the client's count and the replies it held, then the reply after it; a reply twice over counts once
  assert.deepEqual(cost.models['claude-opus-5-5'], { input: 13, output: 140, cache_read: 1000, cache_write: 50, reasoning: 5, calls: 2 })
  assert.deepEqual(cost.models['claude-haiku-5-5'], { input: 5, output: 7, cache_read: 0, cache_write: 0, calls: 1 })
  assert.deepEqual(cost.tokens, { input: 18, output: 147, cache_read: 1000, cache_write: 50 })
  assert.equal(cost.source, 'mixed') // the client's count does not hold it all: no money is claimed
  assert.equal(cost.usd, undefined)
  assert.equal(cost.seconds, 19)
  assert.equal(cost.used_at, (T + 20_000) / 1000)
})

test('a Codex thread is counted by response, its earlier files under the model it began on', async () => {
  const { usedCodex, costOf } = await import('../src/meter.js')
  const pc = computer('http://127.0.0.1:1')
  const cost = costOf(usedCodex(codexLog(pc.codex, '0199aaaa-1111-2222-3333-444455556666')))
  assert.deepEqual(cost.models['gpt-5.5'], { input: 260, output: 30, cache_read: 40, cache_write: 0, reasoning: 10, calls: 1 })
  assert.equal(cost.source, 'token_usage_record')
})

test('the CLI counts as the site’s kit does', { skip: !KIT ? 'no site checkout (SHOAL_SITE_REPO)' : spawnSync('python3', ['--version']).status !== 0 && 'no python3' }, async () => {
  const { usedClaude, usedCodex, costOf } = await import('../src/meter.js')
  const pc = computer('http://127.0.0.1:1')
  const c = claudeLog(pc.claude, 'c-1'), x = codexLog(pc.codex, '0199aaaa-1111-2222-3333-444455556666')
  const kit = spawnSync('python3', ['-I', '-c', `
import sys, json, importlib.util
s = importlib.util.spec_from_file_location("kit", sys.argv[1]); k = importlib.util.module_from_spec(s); s.loader.exec_module(k)
print(json.dumps([k.cost_of(k.used_claude(sys.argv[2])), k.cost_of(k.used_codex(sys.argv[3]))]))`, KIT, c, x], { encoding: 'utf8', env: { ...process.env, HOME: pc.home } })
  assert.equal(kit.status, 0, kit.stderr)
  assert.deepEqual(JSON.parse(kit.stdout), [costOf(usedClaude(c)), costOf(usedCodex(x))])
})

test('a turn’s end tells the site what the session used, once; numbers alone, and again only when they change', async t => {
  const s = await site(t)
  const pc = computer(s.base)
  const log = claudeLog(pc.claude, 'c-1')
  pc.mark('c-1')
  const stop = () => pc.shoal(['hook', 'Stop', 'claude-code'], { input: JSON.stringify({ session_id: 'c-1', transcript_path: log, cwd: pc.home }) })
  assert.equal((await stop()).code, 0)
  assert.ok(await until(() => s.seen.length === 1), 'the hook’s meter reported')
  const [body] = s.seen
  assert.deepEqual(Object.keys(body).sort(), ['client', 'cost', 'kit', 'model', 'session'])
  assert.equal(body.session, 'c-1')
  assert.equal(body.client, 'claude-code')
  assert.equal(body.model, 'claude-opus-5-5')
  assert.deepEqual(body.cost.tokens, { input: 18, output: 147, cache_read: 1000, cache_write: 50 })
  assert.ok(!JSON.stringify(body).includes(pc.home), 'no path goes to the site')
  assert.ok(await until(() => pc.cost('c-1').owed === false), 'written down as sent, once the site answered')
  // read again with nothing new (as the session ends: a turn's end waits a minute since the last read): nothing sent
  assert.equal((await pc.shoal(['meter', 'claude-code', 'c-1', log, 'end'])).code, 0)
  assert.equal(s.seen.length, 1)
  // a reply more: sent again
  writeFileSync(log, readFileSync(log, 'utf8') + JSON.stringify(reply('m4', 'claude-opus-5-5', 40, { input_tokens: 2, output_tokens: 3 })) + '\n')
  await pc.shoal(['meter', 'claude-code', 'c-1', log, 'end'])
  assert.equal(s.seen.length, 2)
  assert.equal(s.seen[1].cost.tokens.output, 150)
})

test('a session of no site work is never read; one a site did not take is owed, and the sweep sends it', async t => {
  let up = false
  const s = await site(t, () => (up ? null : 503))
  const pc = computer(s.base)
  claudeLog(pc.claude, 'mine') // worked on the site
  claudeLog(pc.claude, 'other') // the person's own, not on the site
  pc.mark('mine')
  // the sweep finds the session never counted; the site is down: owed
  assert.equal((await pc.shoal(['meter', 'sweep'])).code, 0)
  assert.equal(s.seen.length, 1)
  assert.equal(pc.cost('mine').owed, true)
  assert.equal(pc.cost('other'), null)
  // the site back: the next sweep sends what was owed, and still nothing of the other session
  up = true
  await pc.shoal(['meter', 'sweep'])
  assert.deepEqual(s.seen.map(b => b.session), ['mine', 'mine'])
  assert.equal(pc.cost('mine').owed, false)
  assert.ok(!existsSync(join(pc.run, `${pc.name('other')}.cost`)))
})

test('a count whose task the site refuses goes once more without it', async t => {
  const s = await site(t, b => (b.cost.task ? 422 : null))
  const pc = computer(s.base)
  const log = codexLog(pc.codex, '0199aaaa-1111-2222-3333-444455556666')
  writeFileSync(join(pc.run, `${pc.name('0199aaaa-1111-2222-3333-444455556666')}.task`), JSON.stringify({ task: 'ada/x#3' }))
  assert.equal((await pc.shoal(['meter', 'codex', '0199aaaa-1111-2222-3333-444455556666', log])).code, 0)
  assert.deepEqual(s.seen.map(b => b.cost.task ?? null), ['ada/x#3', null])
  assert.equal(pc.cost('0199aaaa-1111-2222-3333-444455556666').owed, false)
})

test('a command run in a session counts it once its log is still, where no hook ran (Codex untrusted)', async t => {
  const s = await site(t)
  const pc = computer(s.base)
  const id = '0199bbbb-1111-2222-3333-444455556666', log = codexLog(pc.codex, id)
  const old = new Date(Date.now() - 300_000)
  utimesSync(log, old, old) // still for five minutes: counted at once, and the meter stops
  await pc.shoal(['get', 'user'], { env: { CODEX_THREAD_ID: id } })
  assert.ok(await until(() => s.seen.some(b => b.session === id)), 'the command’s meter reported')
  assert.equal(s.seen.find(b => b.session === id).client, 'codex')
  // signed out: a command starts no meter
  const id2 = '0199cccc-1111-2222-3333-444455556666', log2 = codexLog(pc.codex, id2)
  utimesSync(log2, old, old)
  const conf = join(pc.home, '.shoal', `agent.${new URL(s.base).host}.json`)
  writeFileSync(conf, JSON.stringify({ ...JSON.parse(readFileSync(conf, 'utf8')), out: true }))
  await pc.shoal(['meter', 'codex', id2, log2])
  await new Promise(r => setTimeout(r, 500))
  assert.ok(!s.seen.some(b => b.session === id2))
})

test('a process started in the background is this CLI itself, never whatever loaded its files (a test runner)', async () => {
  const { ENTRY } = await import('../src/home.js')
  assert.equal(ENTRY, CLI)
  for (const f of ['meter.js', 'hooks.js']) assert.ok(!readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').includes('process.argv[1]'), f)
})
