import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CLIENTS } from '../src/clients.js'

const cli = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const windows = process.platform === 'win32'

function terminal(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'shoal-auth-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'client bins & tools')
  mkdirSync(bin)
  const home = join(root, 'shoal-home')
  const env = { ...process.env, HOME: root, USERPROFILE: root, PATH: bin, PATHEXT: '.EXE;.CMD;.BAT', SHOAL_HOME: home }
  const stub = (name, status = 0) => {
    const contents = windows
      ? `@echo off\r\necho client:${name} %*\r\n>&2 echo native cwd:"%CD%"\r\nexit /b ${status}\r\n`
      : `#!/bin/sh\nprintf 'client:${name} %s\\n' "$*"\nprintf 'native cwd:"%s"\\n' "$PWD" >&2\nexit ${status}\n`
    writeFileSync(join(bin, windows ? `${name}.cmd` : name), contents, { mode: 0o755 })
  }
  const project = join(root, 'project')
  mkdirSync(project)
  const run = (...args) => spawnSync(process.execPath, [cli, 'auth', ...args], { cwd: project, env, encoding: 'utf8' })
  return { env, home, project, root, run, stub }
}

test('shoal auth starts each registered client’s own model sign-in, or says where it is', t => {
  const { home, root, run, stub } = terminal(t)
  // null: the client signs in within a session or its app, and shoal auth says how rather than start one
  const commands = {
    'claude-code': 'auth login', codex: 'login', copilot: 'login', 'gemini-cli': null,
    opencode: 'auth login', 'qwen-code': null, cursor: 'login', antigravity: null,
    amp: null, cline: null, dsh: null, goose: null, grokbuild: null, hermes: null, kiro: null,
    kimi: null, mcode: null, omp: null, openclaw: null, pi: null, trae: null,
  }
  assert.deepEqual(Object.keys(commands).sort(), CLIENTS.map(c => c.id).sort())
  for (const { id, bin, name } of CLIENTS) {
    stub(bin)
    const result = run(id)
    assert.equal(result.status, 0, result.stderr)
    if (commands[id] === null) {
      assert.match(result.stdout, new RegExp(`^${name} signs in within`))
      assert.doesNotMatch(result.stdout + result.stderr, /client:|native cwd/)
      continue
    }
    assert.equal(result.stdout.trim(), `client:${bin} ${commands[id]}`)
    const nativeCwd = result.stderr.match(/native cwd:"([^"]+)"/)?.[1]
    assert.equal(basename(nativeCwd), basename(root))
  }
  assert.match(run('qwen').stdout, /\/auth and choose Qwen Account with Subscription/)
  assert.match(run('opencode').stderr, /choose OpenAI, then sign in with ChatGPT/)
  assert.equal(existsSync(home), false)
})

test('shoal auth reports usage, missing clients, and native exit status', t => {
  const { env, project, run, stub } = terminal(t)
  assert.match(run('--help').stdout, /^shoal auth <client>\n/)
  for (const args of [[], ['unknown'], ['codex', 'openai'], ['opencode', 'openai'], ['opencode', 'openai', 'extra']]) {
    const invalid = run(...args)
    assert.equal(invalid.status, 1)
    assert.match(invalid.stderr, /shoal auth <client>\n/)
    assert.equal(invalid.stdout, '')
  }
  const missing = run('codex')
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /Codex was not found on PATH/)
  env.PATH = ['', '.', env.PATH].join(delimiter)
  writeFileSync(join(project, windows ? 'codex.cmd' : 'codex'), windows ? '@echo unsafe\r\n' : '#!/bin/sh\necho unsafe\n', { mode: 0o755 })
  assert.match(run('codex').stderr, /Codex was not found on PATH/)
  stub('codex', 7)
  assert.equal(run('codex').status, 7)
})
