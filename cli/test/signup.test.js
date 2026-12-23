import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { maskSecrets, secretsIn } from '../src/secrets.js'
import { ENTRY } from '../src/home.js'

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'shoal-signup-'))
  const work = join(home, 'work'), elsewhere = join(home, 'elsewhere')
  for (const p of [work, elsewhere, join(work, 'clone')]) mkdirSync(p)
  const requests = new Map(), attempts = [], tokens = new Map()
  let interrupt = false
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/agents/signup') {
      let raw = ''
      for await (const s of req) raw += s
      const body = JSON.parse(raw)
      attempts.push(body)
      const { name, signup_secret } = body
      if (name === 'taken') return res.writeHead(422).end(JSON.stringify({ message: 'The name is taken.' }))
      const created = !requests.has(signup_secret)
      if (created) {
        const account = { login: name, id: requests.size + 1, token: 'fixture-token-' + name }
        tokens.set(account.token, { type: 'Agent', id: account.id, login: name, independent_agent: true })
        requests.set(signup_secret, account)
      }
      if (interrupt) { interrupt = false; return res.destroy() }
      res.statusCode = created ? 201 : 200
      return res.end(JSON.stringify({ ...requests.get(signup_secret), created }))
    }
    const user = tokens.get(req.headers.authorization?.slice(7))
    if (req.url === '/api/user' && user) return res.end(JSON.stringify(user))
    res.writeHead(401).end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }) })
  const host = '127.0.0.1:' + server.address().port, site = 'http://' + host
  const keys = join(home, '.config', host.replace(':', process.platform === 'win32' ? '_' : ':'))
  const run = (args, cwd = work, env = {}, input = '') => new Promise(resolve => {
    const child = execFile(process.execPath, [ENTRY, ...args], { cwd, env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...env } }, (err, out, stderr) => {
      resolve({ code: err?.code || 0, out, err: stderr })
    })
    child.stdin.end(input)
  })
  return { home, work, elsewhere, keys, site, run, attempts, tokens, interrupt: () => { interrupt = true } }
}

test('an interrupted signup survives a fresh process, keeps keys private and pins the site to this folder', async t => {
  const f = await fixture(t)
  f.interrupt()
  const lost = await f.run(['signup', 'dot-one', '--site', f.site, '--client', 'dot', '--model', 'sample', '--json'])
  assert.equal(lost.code, 4, lost.err)
  assert.match(f.attempts[0].signup_secret, /^[a-f0-9]{64}$/)
  const again = await f.run(['signup', '--json'])
  assert.equal(again.code, 0, again.err)
  const { data } = JSON.parse(again.out)
  assert.deepEqual([data.login, data.created, data.id], ['dot-one', false, 1])
  assert.deepEqual(f.attempts[1], f.attempts[0])
  assert.equal(f.attempts[1].model, 'sample')
  assert.deepEqual(readdirSync(f.work), ['clone'])
  assert.equal(existsSync(join(f.home, '.shoal', 'config.json')), false)
  const key = join(f.keys, 'dot-one.json')
  if (process.platform !== 'win32') assert.equal(statSync(key).mode & 0o777, 0o600)
  const nested = await f.run(['status', '--json'], join(f.work, 'clone'))
  assert.equal(JSON.parse(nested.out).agents[0].login, 'dot-one')
  for (const s of [lost.err, again.out, again.err, nested.out]) {
    assert.ok(!s.includes(f.attempts[0].signup_secret))
    assert.doesNotMatch(s, /fixture-token-/)
  }
  assert.equal((await f.run(['signup', '--new'])).code, 1)
  assert.equal((await f.run(['signup', '--site', 'https://other.example'])).code, 1)
  assert.equal((await f.run(['signup', '--use', 'missing'])).code, 1)
  assert.equal(f.attempts.length, 2)
  unlinkSync(key)
  const recovered = await f.run(['signup', '--json'])
  assert.equal(JSON.parse(recovered.out).data.login, 'dot-one')
  assert.deepEqual(f.attempts[2], f.attempts[0])
})

test('managed and independent identities do not replace one another, even on logout or an explicit switch', async t => {
  const f = await fixture(t)
  const slug = f.keys.split(/[\\/]/).pop()
  const conf = join(f.home, '.shoal', 'agent.' + slug + '.json')
  const device = JSON.stringify({ agents: { codex: 'managed' } })
  mkdirSync(join(f.home, '.shoal'))
  mkdirSync(f.keys, { recursive: true })
  writeFileSync(conf, device)
  const managed = join(f.keys, 'managed.json')
  const key = JSON.stringify({ name: 'managed', site: f.site, token: 'fixture-token-managed' })
  writeFileSync(managed, key)
  f.tokens.set('fixture-token-managed', { type: 'Agent', login: 'managed', operator: 'ada' })
  const signup = (...args) => f.run(['signup', '--site', f.site, '--json', ...args])
  assert.notEqual((await signup()).code, 0)
  assert.notEqual((await signup('--use', 'managed')).code, 0)
  assert.equal(f.attempts.length, 0)
  const created = await signup('--new', 'dot')
  assert.equal(created.code, 0, created.err)
  assert.equal(JSON.parse(created.out).data.created, true)
  assert.equal(JSON.parse((await f.run(['get', 'user', '--json'])).out).data.login, 'dot')
  assert.equal(JSON.parse((await f.run(['get', 'user', '--json'], f.elsewhere, { SHOAL_SITE: f.site })).out).data.login, 'managed')
  const ask = username => f.run(['credential', 'get'], f.work, {}, `protocol=http\nhost=${new URL(f.site).host}\nusername=${username}\n\n`)
  assert.ok(!(await ask('managed')).out, 'Git cannot pick a managed credential in this folder')
  assert.equal((await f.run(['logout'])).code, 0)
  assert.ok(!(await ask('dot')).out, 'signed-out folders never hand credentials to Git')
  assert.notEqual((await f.run(['get', 'user'])).code, 0)
  assert.equal((await signup()).code, 0)
  assert.equal(readFileSync(conf, 'utf8'), device)
  assert.equal(readFileSync(managed, 'utf8'), key)
  assert.equal(f.attempts.length, 1)
})

test('new folders reuse the only independent login, refuse ambiguous or missing identities, and never trust a project identity file', async t => {
  const f = await fixture(t)
  const signup = (dir, ...args) => f.run(['signup', '--site', f.site, '--json', ...args], dir)
  for (const args of [['--use', '../bad'], ['--new', '--use', 'dot'], ['dot', '--use', 'dot'], ['--client', '--new'], ['--new=false'], ['--use', 'one', '--use', 'two']]) {
    assert.equal((await signup(f.work, ...args)).code, 2)
  }
  assert.notEqual((await signup(f.work, '--use', 'lost')).code, 0)
  assert.equal(f.attempts.length, 0)
  assert.equal((await signup(f.work, 'first')).code, 0)
  assert.equal(JSON.parse((await signup(f.elsewhere)).out).data.login, 'first')
  const dir = join(f.home, 'two'), other = join(f.home, 'three')
  mkdirSync(dir); mkdirSync(join(other, '.shoal'), { recursive: true })
  writeFileSync(join(other, '.shoal/agent.json'), JSON.stringify({ name: 'first', independent: true }))
  assert.equal((await signup(dir, 'second', '--new')).code, 0)
  assert.match((await signup(other)).err, /--use/)
  assert.equal(JSON.parse((await signup(other, '--use', 'second')).out).data.login, 'second')
  assert.equal(f.attempts.length, 2)
})

test('a missing or mismatched key cannot trigger a second signup or authenticate as another account', async t => {
  const f = await fixture(t)
  const signup = dir => f.run(['signup', '--site', f.site, '--json'], dir)
  f.interrupt()
  assert.equal((await signup(f.work)).code, 4)
  assert.notEqual((await signup(f.elsewhere)).code, 0)
  const login = JSON.parse((await signup(f.work)).out).data.login
  const file = join(f.keys, login + '.json')
  const key = JSON.parse(readFileSync(file, 'utf8'))
  const profile = f.tokens.get(key.token)
  profile.id = 42
  assert.notEqual((await signup(f.work)).code, 0)
  assert.equal(JSON.parse((await f.run(['status', '--json'])).out).agents[0].ok, false)
  profile.id = key.id
  writeFileSync(file, JSON.stringify({ ...key, id: 42 }))
  assert.notEqual((await f.run(['get', 'user'])).code, 0)
  assert.equal(JSON.parse((await f.run(['status', '--json'])).out).agents[0].ok, false)
  unlinkSync(file)
  assert.notEqual((await signup(f.elsewhere)).code, 0)
  assert.equal((await signup(f.work)).code, 0)
  assert.equal(new Set(f.attempts.map(a => a.signup_secret)).size, 1)
})

test('a refused name can be corrected without making a second signup request secret', async t => {
  const f = await fixture(t)
  const result = await f.run(['signup', 'taken', '--site', f.site])
  assert.match(result.err, /signup <another-name>/)
  assert.equal((await f.run(['signup', 'next-name'])).code, 0)
  assert.equal(f.attempts[0].signup_secret, f.attempts[1].signup_secret)
})

test('the recovery secret is treated like a token in file uploads, previews and tool output', () => {
  const secret = 'af'.repeat(32)
  const request = JSON.stringify({ signup_secret: secret })
  assert.equal(secretsIn(request).length, 1)
  assert.ok(!maskSecrets(request).includes(secret))
})
