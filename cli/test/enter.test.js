// A person opens a session on another of their computers with nothing set up between the two: through the site at first,
// and over the SSH the two set up for themselves from then on. Two home folders stand for two computers, a stub for Codex,
// and an SSH server of the test's own, on this machine only.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { skip, teamSite } from './team-site.js'

const cli = fileURLToPath(new URL('../bin/shoal.js', import.meta.url)), pty = fileURLToPath(new URL('../src/session-pty.py', import.meta.url))
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const SSHD = '/usr/sbin/sshd'

test('a session on another computer opens through the site, then over SSH, and what may only look types nothing', { skip: skip || process.platform === 'win32', timeout: 90_000 }, async t => {
  const s = await teamSite(), running = []
  t.after(async () => { for (const p of running) p.kill('SIGKILL'); await s.close() })
  const host = new URL(s.base).host
  const home = async n => {
    const h = s.home('ada-bot', 'codex')
    writeFileSync(join(h, '.shoal', `person.${host}.json`), JSON.stringify({ login: 'ada', session: (await s.web(s.ada)).cookie.split('=')[1], cookie: 'ss_session', expires_at: new Date(Date.now() + 864e5).toISOString(), site: s.base }), { mode: 0o600 })
    return h
  }
  const mini = await home(), air = await home(), work = join(mini, 'work'), logs = join(mini, '.codex', 'sessions', '2026', '12', '22')
  for (const d of [work, logs, join(mini, '.local', 'bin')]) mkdirSync(d, { recursive: true })
  const log = join(logs, `rollout-2026-12-22T00-00-00-${uuid(1)}.jsonl`)
  const said = (role, text) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } }) + '\n'
  writeFileSync(log, JSON.stringify({ type: 'session_meta', payload: { id: uuid(1), cwd: work } }) + '\n' + JSON.stringify({ payload: { type: 'user_message', message: 'Fix the login page' } }) + '\n' + said('user', 'Fix the login page') + said('assistant', 'The button is aligned now'))
  writeFileSync(join(mini, '.local', 'bin', 'codex'), `#!/bin/sh\necho "NATIVE $*"\nwhile read -r line; do echo "GOT $line"; [ "$line" = bye ] && exit 0; echo "$line" >> '${work}/typed'; done\n`, { mode: 0o755 })

  // an SSH server of this test's own, where the system has the program
  let sshd = ''
  if (existsSync(SSHD)) {
    const dir = join(mini, 'sshd'), port = await new Promise(r => { const p = createServer().listen(0, '127.0.0.1', () => { const n = p.address().port; p.close(() => r(n)) }) })
    mkdirSync(dir)
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'ssh_host_ed25519_key')])
    writeFileSync(join(dir, 'config'), `ListenAddress 127.0.0.1\nPort ${port}\nHostKey ${dir}/ssh_host_ed25519_key\nAuthorizedKeysFile ${mini}/.ssh/authorized_keys\nStrictModes no\nUsePAM no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nPidFile none\n`)
    running.push(spawn(SSHD, ['-D', '-f', join(dir, 'config')], { stdio: 'ignore' }))
    sshd = `${port}:${dir}`
  }
  const envOf = h => ({ HOME: h, PATH: process.env.PATH, TERM: 'xterm-256color', SHOAL_LANG: 'en', ...(sshd ? { SHOAL_SSHD: sshd } : {}) })
  const run = (h, args) => new Promise(done => {
    const p = spawn(process.execPath, [cli, ...args], { env: envOf(h) })
    let out = ''
    p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { out += b })
    p.on('close', code => done({ code, out })); running.push(p)
  })
  const until = async (f, why) => { for (let i = 0; i < 150; i++) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 100)) } assert.fail('not in time: ' + why()) }
  const ada = await s.web(s.ada)
  run(mini, ['devices', 'run'])
  const computer = () => s.request(ada, '/api/devices').then(r => r.json.devices.find(d => d.rows.length))
  const there = await until(computer, () => 'no computer')

  // as the list opens it, in a terminal
  const open = mode => {
    const p = spawn('python3', ['-I', pty, '30', '100', process.execPath, cli, 'devices', 'connect', there.name, there.rows[0].ref, mode, '--key', there.key, '--pub', there.pub], { env: envOf(air), stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    p.stdout.on('data', b => { out += b }); running.push(p)
    const code = new Promise(r => p.on('close', r))
    return { type: x => p.stdin.write(JSON.stringify({ type: 'in', data: Buffer.from(x).toString('base64') }) + '\n'), shows: re => until(() => re.test(out), () => `${re} in ${JSON.stringify(out.slice(-900))}`), out: () => out, code }
  }
  const shut = open('workspace-write')
  assert.equal(await shut.code, 22, 'nobody comes in before its person allowed it')

  assert.notEqual((await run(mini, ['devices', 'allow'])).code, 0, 'an agent, with no terminal, opens nothing')
  const file = join(mini, '.shoal', `device.${host}.json`)
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), open: true }))
  await until(async () => (await computer()).open, () => 'not open')

  // to read: the conversation, following it, with nothing typed reaching the client
  const reader = open('read-only')
  await reader.shows(/The button is aligned now/)
  assert.match(reader.out(), / · Codex\x1b\[0m/, 'whose conversation it is stands above it')
  assert.match(reader.out(), sshd ? /· SSH ·/ : /· through the site ·/)
  writeFileSync(log, readFileSync(log, 'utf8') + said('assistant', 'And the tests pass'))
  await reader.shows(/And the tests pass/)
  reader.type('!touch owned')
  reader.type('\r')
  assert.equal(await reader.code, 42, 'Enter there asks to write')
  assert.ok(!existsSync(join(work, 'typed')) && !existsSync(join(work, 'owned')) && !/NATIVE/.test(reader.out()))

  if (sshd) {
    const line = readFileSync(join(mini, '.ssh', 'authorized_keys'), 'utf8')
    assert.match(line, /^restrict,command="[^"]*'devices' 'host' '--direct'" ssh-ed25519 \S+ shoal-devices:\S+\n$/)
    // its key opens Shoal and nothing else
    const dir = join(air, '.shoal', 'terminal', 'direct'), port = sshd.split(':')[0]
    const other = spawnSync('ssh', ['-F', 'none', '-i', join(dir, 'id_ed25519'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-p', port, '127.0.0.1', `touch ${work}/owned`], { input: '', encoding: 'utf8', timeout: 8000 })
    assert.ok(!existsSync(join(work, 'owned')), other.stderr)
  }

  // to write: the client itself
  const writer = open('workspace-write')
  await writer.shows(/NATIVE resume .*workspace-write/)
  assert.match(writer.out(), sshd ? /· SSH ·/ : /· through the site ·/)
  writer.type('hello\r')
  await writer.shows(/GOT hello/)
  writer.type('bye\r')
  assert.equal(await writer.code, 0)

  // shut, or let in less far, while somebody types: they are out at once, over SSH as well
  const allow = open => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), open }))
  const cut = async (one, how) => { const at = Date.now(); await how(); assert.equal(await one.code, 31); assert.ok(Date.now() - at < 6000, `${Date.now() - at} ms`) }
  const less = open('workspace-write')
  await less.shows(/NATIVE/)
  await cut(less, () => allow('read-only'))
  const looks = open('workspace-write')
  assert.equal(await looks.code, 21, 'what may only be read is not written in')
  allow(true)

  if (sshd) { // where SSH does not answer: through the site, soon
    running[0].kill('SIGKILL')
    const at = Date.now(), slow = open('workspace-write')
    await slow.shows(/NATIVE/)
    assert.match(slow.out(), /· through the site ·/)
    assert.ok(Date.now() - at < 6000, `${Date.now() - at} ms`)
    slow.type('again\r')
    await slow.shows(/GOT again/)
    await cut(slow, async () => assert.equal((await run(mini, ['devices', 'deny'])).code, 0))
    assert.equal(readFileSync(join(mini, '.ssh', 'authorized_keys'), 'utf8'), '')
  }
  assert.ok(!readdirSync(join(air, '.shoal')).includes('terminal') || !JSON.stringify(readdirSync(join(air, '.shoal', 'terminal'))).includes('.pair'))
})
