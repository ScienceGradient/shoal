// Work given to a session on another of a person's computers: it runs there with nobody at either end, outlives the
// connection, and what it answers comes back, to the command, to `status` or to the session that gave it. Two home
// folders stand for two computers, and stubs for Codex and Claude Code.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { skip, teamSite } from './team-site.js'

const cli = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

test('work goes to a session on another computer and its answer comes back', { skip: skip || process.platform === 'win32', timeout: 60_000 }, async t => {
  const s = await teamSite(), running = []
  t.after(async () => { for (const p of running) p.kill('SIGKILL'); await s.close() })
  const host = new URL(s.base).host
  const home = async () => {
    const h = s.home('ada-bot', 'codex')
    writeFileSync(join(h, '.shoal', `person.${host}.json`), JSON.stringify({ login: 'ada', session: (await s.web(s.ada)).cookie.split('=')[1], cookie: 'ss_session', expires_at: new Date(Date.now() + 864e5).toISOString(), site: s.base }), { mode: 0o600 })
    return h
  }
  const mini = await home(), air = await home(), work = join(mini, 'work'), bin = join(mini, '.local', 'bin'), log = join(mini, '.codex', 'sessions', '2026', '12', '22')
  for (const d of [work, bin, log]) mkdirSync(d, { recursive: true })
  const session = (n, title) => writeFileSync(join(log, `rollout-2026-12-22T00-00-00-${uuid(n)}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: uuid(n), cwd: work } }) + '\n' + JSON.stringify({ payload: { type: 'user_message', message: title } }) + '\n')
  session(1, 'Fix the login page'); session(2, 'Tune the training run')
  // the stub: it notes how it was run and what it was told, waits while told to, and answers
  writeFileSync(join(bin, 'codex'), `#!/bin/sh
[ "$1" = --version ] && echo "codex 1.0" && exit 0
in=$(cat)
echo "RUN $* :: $in" >> '${work}/runs'
case "$in" in *slowly*) while [ ! -e '${work}/go' ]; do sleep 0.1; done;; esac
case "$in" in *break*) exit 3;; esac
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"All 12 tests pass"}}' '{"type":"turn.completed"}'
`, { mode: 0o755 })
  const run = (h, args, env = {}, input = '') => new Promise(done => {
    const p = spawn(process.execPath, [cli, ...args], { env: { HOME: h, PATH: process.env.PATH, SHOAL_LANG: 'en', ...env } })
    let out = '', err = ''
    p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { err += b })
    p.stdin.on('error', () => {}); p.stdin.end(input)
    p.on('close', code => done({ code, out, err })); running.push(p)
  })
  const json = async (h, args, env) => { const r = await run(h, [...args, '--json'], env); try { return { code: r.code, ...JSON.parse(r.out || r.err) } } catch { assert.fail(r.out + r.err) } }
  const until = async (f, why) => { for (let i = 0; i < 200; i++) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 100)) } assert.fail('not in time: ' + why) }
  const runs = () => (existsSync(join(work, 'runs')) ? readFileSync(join(work, 'runs'), 'utf8') : '')
  const file = join(mini, '.shoal', `device.${host}.json`), allow = open => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), open }))
  const service = run(mini, ['devices', 'run'])
  const listed = await until(async () => { const r = await json(air, ['dispatch', 'list']); return r.data?.length === 2 && r.data }, 'no sessions listed')
  const login = listed.find(x => x.title === 'Fix the login page')

  const closed = await json(air, ['dispatch', 'login', 'run the tests'])
  assert.equal(closed.error.type, 'denied', 'nobody gives work to a computer that lets no one in')
  allow(true)
  await until(async () => (await json(air, ['dispatch', 'list'])).data.every(x => x.open), 'not open')

  // waited for
  const got = await json(air, ['dispatch', 'login', 'run the tests'])
  assert.equal(got.data?.state, 'done', JSON.stringify(got))
  assert.equal(got.data.answer, 'All 12 tests pass')
  assert.match(runs(), new RegExp(`RUN .*--sandbox workspace-write.*exec resume ${uuid(1)} .*approval_policy="never".* :: run the tests`))
  assert.equal((await json(air, ['dispatch', 'work', 'run the tests'])).error.type, 'conflict', 'words that fit two sessions name neither')
  assert.equal((await json(air, ['dispatch', 'nowhere', 'run the tests'])).error.type, 'not_found')

  // not waited for: the service there stops and starts meanwhile, a second one for the session waits its turn, and the
  // session that gave the first hears of it at its next turn, once
  const from = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'session-a', SHOAL_CLIENT: 'codex' }
  const slow = (await json(air, ['dispatch', login.session, 'slowly, please', '--wait', '0'], from)).data
  assert.notEqual(slow.state, 'done')
  const state = async id => (await json(air, ['dispatch', 'status', id])).data.state
  await until(async () => (await state(slow.id)) === 'running', 'not running')
  const next = (await json(air, ['dispatch', login.session, 'then this', '--wait', '0'])).data
  await until(async () => (await state(next.id)) === 'waiting', 'not waiting')
  running[0].kill('SIGTERM')
  await service
  run(mini, ['devices', 'run'])
  const heard = async () => (await run(air, ['hook', 'UserPromptSubmit', 'codex'], {}, JSON.stringify({ session_id: 'session-a', cwd: air, hook_event_name: 'UserPromptSubmit' }))).out
  assert.doesNotMatch(await heard(), /12 tests/)
  writeFileSync(join(work, 'go'), '')
  await until(() => { const d = join(air, '.shoal', 'terminal', 'sent'); return readdirSync(d).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(join(d, f), 'utf8'))).every(x => x.state === 'done') }, 'the answers did not come')
  assert.match(await heard(), /Fix the login page.*answered:.*All 12 tests pass/)
  assert.doesNotMatch(await heard(), /12 tests/, 'said once')
  assert.equal(runs().match(/slowly, please/g).length, 1, 'a connection that came back starts nothing twice')
  assert.ok(runs().indexOf('slowly, please') < runs().indexOf('then this'))

  // a session that sits idle is woken by it
  unlinkSync(join(work, 'go'))
  await json(air, ['dispatch', login.session, 'slowly, for b', '--wait', '0'], { ...from, CLAUDE_CODE_SESSION_ID: 'session-b' })
  const idle = run(air, ['listen', 'codex'], {}, JSON.stringify({ session_id: 'session-b', cwd: air, hook_event_name: 'Stop' }))
  await until(() => runs().includes('for b'), 'not begun')
  writeFileSync(join(work, 'go'), '')
  const woken = await idle
  assert.equal(woken.code, 2, woken.out + woken.err); assert.match(woken.err, /answered:\n\nAll 12 tests pass/)

  // a session of its own beside it; one that fails; one that is stopped
  await json(air, ['dispatch', login.session, 'in a new one', '--new'])
  assert.doesNotMatch(runs().split('\n').find(l => l.includes('in a new one')), /resume/)
  const bad = await json(air, ['dispatch', login.session, 'break'])
  assert.equal(bad.code, 1); assert.equal(bad.data.state, 'failed'); assert.match(bad.data.why, /exited before/)
  unlinkSync(join(work, 'go'))
  const long = (await json(air, ['dispatch', login.session, 'slowly again', '--wait', '0'])).data
  await until(async () => (await state(long.id)) === 'running', 'not running again')
  assert.equal((await json(air, ['dispatch', 'stop', long.id.slice(0, 8)])).data.state, 'stopped')

  // to read only
  allow('read-only')
  const refused = await json(air, ['dispatch', login.session, 'write something'])
  assert.equal(refused.data.state, 'failed'); assert.match(refused.data.why, /read, not write/)
  assert.doesNotMatch(runs(), /write something/)
})
