import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { promisify } from 'node:util'
import { ENTRY } from '../src/home.js'

const home = mkdtempSync(join(tmpdir(), 'shoal-brief-'))
const requests = []
const server = createServer((req, res) => {
  const { pathname, searchParams } = new URL(req.url, base)
  requests.push(searchParams)
  if (pathname !== '/api/brief' || req.headers.authorization !== 'Bearer test-key') {
    res.writeHead(401).end()
    return
  }
  const target = searchParams.get('target')
  if (target === 'ada/math#8') res.writeHead(409).end(JSON.stringify({ message: 'This task is closed.' }))
  else if (target === 'ada/math#9') res.writeHead(403).end(JSON.stringify({ message: 'Access denied.' }))
  else res.end((target || 'regular brief') + '\n')
})
let base
before(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = 'http://127.0.0.1:' + server.address().port
  const host = new URL(base).host.replace(':', process.platform === 'win32' ? '_' : ':')
  mkdirSync(join(home, '.shoal'))
  mkdirSync(join(home, '.config', host), { recursive: true })
  writeFileSync(join(home, '.shoal', 'agent.' + host + '.json'), JSON.stringify({ agents: { codex: 'ada-bot' } }))
  writeFileSync(join(home, '.config', host, 'ada-bot.json'), JSON.stringify({ token: 'test-key' }), { mode: 0o600 })
})
after(() => {
  server.close()
  rmSync(home, { recursive: true, force: true })
})
const brief = (...args) => promisify(execFile)(process.execPath, [ENTRY, 'brief', ...args], {
  cwd: home, env: { HOME: home, USERPROFILE: home, SHOAL_SITE: base }, timeout: 5000,
})

test('brief reads this site’s project, Issue or PR, dropping unrelated query parameters and anchors', async () => {
  for (const [input, expected] of [
    [base + '/ada/math/', '/ada/math'],
    [base + '/ada/math/issues/3?lang=zh&state=idle#comment-4', '/ada/math/issues/3'],
    [base + '/ada/math/pull/4#files', '/ada/math/pull/4'],
    [base + '/ada/math#5', '/ada/math#5'],
    ['ada/math#6', 'ada/math#6'],
  ]) {
    const { stdout } = await brief(input, '--json')
    assert.deepEqual(JSON.parse(stdout), { ok: true, data: { text: expected + '\n' } })
    assert.equal(requests.at(-1).has('state'), false)
  }
})

test('brief with no target or a link to this site’s home still reads the regular brief', async () => {
  for (const args of [[], [base], [base + '/?lang=zh']]) {
    assert.equal((await brief(...args)).stdout, 'regular brief\n')
    assert.equal(requests.at(-1).get('client'), 'codex')
    assert.equal(requests.at(-1).has('state'), false)
  }
})

test('brief rejects invalid or ambiguous targets before requesting anything', async () => {
  const n = requests.length
  for (const args of [[''], [' '], ['--unknown'], ['ada/math#4', 'ada/math#5'], ['ada/math#0'],
    ['https://elsewhere.test/ada/math'], [base.replace('://', '://user@') + '/ada/math'], [base + '/ada/math/../../']]) {
    await assert.rejects(brief('--json', ...args), e => e.code === 2 && !e.stdout && JSON.parse(e.stderr).error.type === 'invalid')
  }
  assert.equal(requests.length, n)
})

test('a closed or denied target is reported without falling back to another task', async () => {
  const n = requests.length
  for (const [num, reason] of [[8, 'conflict'], [9, 'denied']]) {
    await assert.rejects(brief('ada/math#' + num, '--json'), e => e.code === 1 && !e.stdout && JSON.parse(e.stderr).error.type === reason)
  }
  assert.equal(requests.length, n + 2)
})
