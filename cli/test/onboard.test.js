// `shoal` on a computer nobody is signed in on, at a real terminal (a PTY): one approval in the browser signs the person
// in, connects the computer's agents and goes on into the shell, without the command being typed again.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import { skip, teamSite } from './team-site.js'

const python = process.platform !== 'win32' && spawnSync('python3', ['--version']).status === 0
const ENTRY = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const PTY = `import fcntl,os,pty,select,struct,sys,termios
pid,fd=pty.fork()
if pid==0: os.execvp(sys.argv[1],sys.argv[1:])
fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',40,140,0,0))
while True:
    r,_,_=select.select([fd,0],[],[])
    if 0 in r:
        b=os.read(0,4096)
        if b: os.write(fd,b)
    if fd in r:
        try: b=os.read(fd,65536)
        except OSError: b=b''
        if not b: break
        os.write(1,b)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid,0)[1]))
`
const dir = mkdtempSync(join(tmpdir(), 'shoal-onboard-')), home = join(dir, 'home'), bin = join(dir, 'bin')
let site
before(async () => {
  if (skip || !python) return
  site = await teamSite()
  mkdirSync(join(home, '.shoal'), { recursive: true }); mkdirSync(bin)
  writeFileSync(join(home, '.shoal', 'config.json'), JSON.stringify({ lang: 'en' }))
  symlinkSync(process.execPath, join(bin, 'node'))
  for (const name of ['claude', 'gemini', 'qwen', 'cursor-agent', 'opencode', 'open', 'xdg-open']) { writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, name), 0o755) }
})
after(async () => { await site?.close(); rmSync(dir, { recursive: true, force: true }) })

// SHOAL_NO_STANDBY: this computer's own login services are left alone
let more = {}
const env = () => ({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, TERM: 'xterm-256color', LANG: 'en_US.UTF-8', SHOAL_SITE: site.base, SHOAL_NO_STANDBY: '1', SHOAL_APP_DIRS: '', ...more })
function terminal(...args) {
  const p = spawn('python3', ['-c', PTY, 'node', ENTRY, ...args], { env: env(), cwd: home })
  let said = ''
  p.stdout.on('data', b => { said += b }); p.stderr.on('data', b => { said += b })
  const plain = () => said.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[78=>]/g, '')
  const until = async (want, ms = 30_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) { const m = want.exec(plain()); if (m) return m; await new Promise(r => setTimeout(r, 40)) }
    assert.match(plain(), want)
  }
  return { until, plain, type: s => p.stdin.write(s), ended: new Promise(r => p.on('close', r)) }
}
const conf = () => JSON.parse(readFileSync(join(home, '.shoal', `agent.${new URL(site.base).host}.json`), 'utf8'))
const personFile = () => join(home, '.shoal', `person.${new URL(site.base).host}.json`)
// `keys`: what is pressed in the list of clients before Enter; null where the sign-in shows no list
async function signIn(term, person, keys = '') {
  if (keys !== null) {
    await term.until(/Which coding agents here[\s\S]*Enter goes on[\s\S]*Cursor/)
    term.type(keys)
    term.type('\r')
  }
  const [, code] = await term.until(/\/desktop\/([A-Z0-9]{4}-[A-Z0-9]{4})/)
  const r = await fetch(`${site.base}/desktop/${code}`, { method: 'POST', headers: await site.web(person), body: new URLSearchParams({ answer: 'approve' }), redirect: 'manual' })
  assert.ok(r.status < 400, 'approved: ' + r.status)
}

test('what an approval does is a line each; how to leave one out stays whole, on the row or under it', async () => {
  const { signInHere } = await import('../src/person.js'), { useLang } = await import('../src/lang.js')
  const was = { log: console.log, fetch: globalThis.fetch, cols: process.stdout.columns, lang: process.env.SHOAL_LANG }, lines = []
  process.env.SHOAL_LANG = 'en'; process.stdout.columns = 56
  console.log = s => lines.push(...String(s).replace(/\x1b\[[0-9;]*m/g, '').split('\n'))
  let asked = 0
  globalThis.fetch = async () => (asked++ ? new Response('{}', { status: 410 }) : Response.json({ device_code: 'd', user_code: 'ABCD-EFGH', verification_uri: 'https://x.test/desktop/ABCD-EFGH', interval: 1, expires_in: 60 }))
  try {
    await assert.rejects(signInHere({ browser: false, more: ['One thing', ['Your other computers can open the sessions here and run commands in them', '--no-devices']] }), /lapsed or was declined/)
  } finally { Object.assign(console, { log: was.log }); globalThis.fetch = was.fetch; process.stdout.columns = was.cols; useLang('en'); if (was.lang === undefined) delete process.env.SHOAL_LANG; else process.env.SHOAL_LANG = was.lang }
  assert.ok(lines.includes('    skip: --no-devices'), lines.join('\n'))
  assert.ok(lines.every(l => l.length < 56 || l.includes('https://')), lines.join('\n'))
})

test('what signing in says: short lines in the person’s language, broken between words', { skip: skip || !python }, async () => {
  const away = join(dir, 'zh') // a computer of its own
  mkdirSync(join(away, '.shoal'), { recursive: true })
  writeFileSync(join(away, '.shoal', 'config.json'), JSON.stringify({ lang: 'zh' }))
  more = { HOME: away }
  const term = terminal('login')
  try {
    await term.until(/哪些编码 agent[\s\S]*Cursor/)
    term.type('\r')
    const [page, code] = await term.until(/在浏览器里登录 Shoal[\s\S]*?\/desktop\/([A-Z0-9]{4}-[A-Z0-9]{4})[\s\S]*Ctrl\+C 停止/)
    assert.match(page, /· 把这台电脑上的 Claude Code[\s\S]*接入为你的 agent/)
    await fetch(`${site.base}/desktop/${code}`, { method: 'POST', headers: await site.web(site.ada), body: new URLSearchParams({ answer: 'approve' }), redirect: 'manual' })
    assert.equal(await term.ended, 0)
    const said = term.plain().slice(term.plain().indexOf('已接入'))
    assert.match(said, /已接入 127\.0\.0\.1:\d+，账号 @ada\s+Claude Code +\S+[\s\S]*输入 shoal 进入[\s\S]*看看我在 Shoal 上的团队空间/)
    assert.doesNotMatch(said, /After approval|Found here|Your other computers/)
    for (const row of term.plain().split(/[\r\n]+/)) assert.ok(row.length < 140, row)
  } finally { more = {} }
})

test('`shoal` typed once: one approval, every client connected, and the shell is there', { skip: skip || !python }, async () => {
  const term = terminal()
  await signIn(term, site.ada)
  await term.until(/Signed in as @ada/)
  await term.until(/delta-lab[\s\S]*#design|↓ choose a session/)
  assert.doesNotMatch(term.plain(), /\/connect\/[A-Z0-9]/, 'the agents ask for no approval of their own')
  assert.equal(conf().operator, 'ada')
  const agents = conf().agents
  assert.ok(Object.keys(agents).length >= 5, 'more than one request takes: ' + Object.keys(agents))
  for (const name of Object.values(agents)) assert.ok(existsSync(join(home, '.config', new URL(site.base).host, name + '.json')))
  term.type('\x04')
  assert.equal(await term.ended, 0)
  // the next one is in at once
  const again = terminal()
  await again.until(/↓ choose a session/)
  assert.doesNotMatch(again.plain(), /\/desktop\//)
  again.type('\x04')
  await again.ended
})

test('signed out, and in again as somebody else: this computer goes over to them, with agents of their own', { skip: skip || !python }, async () => {
  const hers = Object.values(conf().agents)
  const session = JSON.parse(readFileSync(personFile(), 'utf8'))
  const out = terminal('logout')
  await out.until(/@ada\) are signed out/)
  assert.equal(await out.ended, 0)
  assert.ok(!existsSync(personFile()))
  assert.equal((await fetch(site.base + '/api/desktop/me', { headers: { cookie: `${session.cookie}=${session.session}` } })).status, 401, 'the session is over on the site too')
  const term = terminal()
  await signIn(term, site.bob)
  await term.until(/↓ choose a session/)
  assert.equal(conf().operator, 'bob')
  for (const name of Object.values(conf().agents)) assert.ok(!hers.includes(name), name)
  term.type('\x04')
  await term.ended
})

test('back as the first account: its own agents again, none new; signed out as oneself alone, or by an older `shoal logout`, the next account is asked for too', { skip: skip || !python }, async () => {
  const agentsOf = async login => (await site.db.all("SELECT a.name FROM users a JOIN users o ON o.id = a.owner_id WHERE o.name = ? AND a.kind = 'agent'", login)).map(r => r.name).sort()
  const known = await agentsOf('ada'), bobs = conf().agents, dir = join(home, '.shoal'), host = new URL(site.base).host
  const lines = join(dir, `history.${host}.json`)
  writeFileSync(lines, JSON.stringify(['a line of bob’s']))
  // /signout in the shell: the computer's agents are still bob's; ada signs in, and all of it goes over to her
  rmSync(personFile())
  const term = terminal()
  await signIn(term, site.ada, null)
  await term.until(/It is @ada’s from now on[\s\S]*↓ choose a session/)
  assert.equal(conf().operator, 'ada')
  assert.deepEqual(await agentsOf('ada'), known, 'no agent is made twice')
  assert.ok(Object.values(conf().agents).every(n => known.includes(n)))
  assert.ok(!existsSync(lines) || !readFileSync(lines, 'utf8').includes('bob'), 'what bob typed is not hers to find')
  term.type('\x04'); await term.ended
  // as 0.15 left it: the computer signed out, the person's session still there
  const file = join(dir, `agent.${host}.json`)
  writeFileSync(file, JSON.stringify({ ...conf(), out: true }))
  const next = terminal()
  await signIn(next, site.bob)
  await next.until(/↓ choose a session/)
  assert.deepEqual([conf().operator, conf().agents, conf().out], ['bob', bobs, undefined])
  assert.match(readFileSync(lines, 'utf8'), /a line of bob’s/)
  next.type('\x04'); await next.ended
})

test('a client unticked is left out, stays unticked the next time, and is the same agent when it is ticked again', { skip: skip || !python }, async () => {
  const had = conf().agents
  const round = async keys => {
    const out = terminal('logout'); await out.ended
    const term = terminal()
    await signIn(term, site.bob, keys)
    await term.until(/↓ choose a session/)
    term.type('\x04'); await term.ended
    return term.plain()
  }
  const said = await round(' ') // the first row, Claude Code
  assert.doesNotMatch(said, /also connects[^\n]*Claude Code/)
  assert.deepEqual(conf().skipped, ['claude-code'])
  const { 'claude-code': claude, ...rest } = had
  assert.deepEqual(conf().agents, rest)
  assert.match(await round(''), /\[ \] Claude Code/)
  assert.deepEqual(conf().agents, rest)
  await round(' ')
  assert.deepEqual(conf().agents, had, 'the same agent as before')
  assert.deepEqual([conf().skipped, conf().aside], [[], undefined])
})

test('the page that approves says whose account it is, and leads to another and back', { skip: skip || !python }, async () => {
  const ask = await (await fetch(site.base + '/api/desktop/connect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ device: 'mini', app: 'Shoal CLI 9.9.9' }) })).json()
  const headers = await site.web(site.ada), at = `/desktop/${ask.user_code}`
  const page = await (await fetch(site.base + at, { headers })).text()
  assert.match(page, /Sign in to Shoal on your computer/)
  assert.match(page, /Signing in as <b[^>]*>@ada<\/b>/)
  assert.match(page, new RegExp(`action="/logout"><input type="hidden" name="next" value="${at}"`))
  const left = await fetch(site.base + '/logout', { method: 'POST', headers, body: new URLSearchParams({ next: at }), redirect: 'manual' })
  assert.equal(left.headers.get('location'), at)
})

test('its person’s other computers may come in without being asked about, unless its person said no; an agent’s session opens nothing', { skip: skip || !python || process.platform !== 'darwin' }, async () => {
  const file = join(home, '.shoal', `device.${new URL(site.base).host}.json`), open = () => JSON.parse(readFileSync(file, 'utf8')).open
  const visit = async (kept, env = {}) => {
    writeFileSync(file, JSON.stringify({ key: 'd'.repeat(32), ...kept }))
    more = env
    const term = terminal('shell')
    await term.until(/↓ choose a session/)
    const said = /can now open the sessions here/.test(term.plain())
    term.type('\x04'); await term.ended; more = {}
    return [open(), said]
  }
  assert.deepEqual(await visit({}, { CLAUDECODE: '1' }), [undefined, false])
  assert.deepEqual(await visit({ open: false }), [false, false])
  assert.deepEqual(await visit({ open: 'read-only' }), ['read-only', false])
  assert.deepEqual(await visit({}), [true, true])
  assert.deepEqual(await visit({ open: true }), [true, false], 'said once')
  // a no outlasts signing out; a yes was that account's
  for (const [kept, left] of [[false, false], [true, undefined]]) {
    writeFileSync(file, JSON.stringify({ key: 'd'.repeat(32), open: kept }))
    const out = terminal('logout'); await out.ended
    assert.equal(open(), left)
  }
})
