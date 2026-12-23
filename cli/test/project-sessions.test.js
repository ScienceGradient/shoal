import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { projectSessions, resumeCommand, sessionHead, sessionTurns } from '../src/project.js'

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-project-sessions-')))
  const env = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  process.env.CODEX_HOME = join(dir, 'codex')
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
  function log(kind, key, rows) {
    const folder = kind === 'codex' ? join(process.env.CODEX_HOME, 'sessions', '2026', '12', '21') : join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'app')
    mkdirSync(folder, { recursive: true })
    const path = join(folder, (kind === 'codex' ? 'rollout-' : '') + key + '.jsonl')
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    return path
  }
  return { dir, log, sessions: (running = null) => projectSessions({ dir, repo: null }, Date.now(), running) }
}

const codexMessage = (role, text) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } })

test('Codex still discovers a session after a large metadata record and an injected project guide', t => {
  const { dir, log, sessions } = fixture(t)
  const guide = '指令'.repeat(50_000)
  const path = log('codex', 'long-context', [
    { type: 'session_meta', payload: { cwd: dir, git: { branch: 'review' }, base_instructions: { text: guide } } },
    codexMessage('user', '# AGENTS.md instructions for /Users/example/app\n' + guide),
    codexMessage('user', '<environment_context>hidden</environment_context>'),
    codexMessage('user', '核对这次修改 🐟'),
  ])
  assert.deepEqual(sessionHead('codex', path), { cwd: dir, branch: 'review', title: '核对这次修改 🐟' })
  assert.deepEqual(sessions().map(s => s.title), ['核对这次修改 🐟'])
})

test('independent sessions with the same first question stay selectable, duplicate logs for one thread appear once', t => {
  const { dir, log, sessions } = fixture(t)
  const first = '11111111-1111-4111-8111-111111111111', second = '22222222-2222-4222-8222-222222222222'
  const meta = { type: 'session_meta', payload: { cwd: dir } }
  const old = log('codex', 'old-' + first, [meta, codexMessage('user', 'first draft')])
  const past = new Date(Date.now() - 10_000)
  utimesSync(old, past, past)
  for (const key of [first, second]) log('codex', key, [meta, codexMessage('user', '继续')])
  const running = ['api', 'web'].map(key => {
    log('claude-code', key, [{ type: 'user', cwd: dir, message: { content: '继续' } }])
    return { sessionId: key, cwd: dir, status: 'idle', name: key }
  })
  const rows = sessions(running)
  assert.deepEqual(rows.map(s => [resumeCommand(s).at(-1), s.title]).sort(), [[first, '继续'], [second, '继续'], ['api', 'api'], ['web', 'web']])
})

test('the preview pairs an answer with its question across large tool output and ignores the output itself', t => {
  const { log } = fixture(t)
  const output = '测试日志'.repeat(100_000)
  const path = log('codex', 'test-output', [
    codexMessage('user', '先看变更'), codexMessage('assistant', '改了三个文件'),
    codexMessage('user', '跑一次集成测试'),
    { type: 'response_item', payload: { type: 'function_call_output', output } },
    codexMessage('assistant', '全部通过'),
  ])
  const latest = { user: '跑一次集成测试', said: '全部通过' }
  const s = { kind: 'codex', log: path }
  assert.deepEqual(sessionTurns(s, 1), [latest])
  assert.deepEqual(sessionTurns(s), [{ user: '先看变更', said: '改了三个文件' }, latest])
})

test('Claude preview reads the text alongside a pasted image even when the image spans multiple blocks', t => {
  const { log } = fixture(t)
  const path = log('claude-code', 'attached', [
    { type: 'user', message: { content: [{ type: 'image', source: { data: 'a'.repeat(600_000) } }, { type: 'text', text: '检查截图里的错误 🐟' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '网络中断' }] } },
  ])
  assert.deepEqual(sessionTurns({ kind: 'claude-code', log: path }), [{ user: '检查截图里的错误 🐟', said: '网络中断' }])
})

test('Codex image requests show the question instead of identical attachment headers in the list and preview', t => {
  const { dir, log, sessions } = fixture(t)
  const text = '# Files mentioned by the user:\n\n## image.png: /tmp/' + 'private/'.repeat(30) +
    'image.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user’s request.\n\n## My request:\n修复会话滚动\n保留分组'
  const path = log('codex', 'attachment', [
    { type: 'session_meta', payload: { cwd: dir } }, codexMessage('user', text), codexMessage('assistant', '完成'),
  ])
  assert.equal(sessionHead('codex', path).title, '修复会话滚动 保留分组')
  assert.deepEqual(sessionTurns(sessions()[0]), [{ user: '修复会话滚动 保留分组', said: '完成' }])
  const normal = log('codex', 'normal', [codexMessage('user', '前言\n## My request:\n保留前言')])
  assert.equal(sessionHead('codex', normal).title, '前言 ## My request: 保留前言')
})

test('a title is what its person asked: not the summary a client opens a carried-on session with, nor what was pasted; a session a program ran with no window says so', t => {
  const { dir, log } = fixture(t)
  const carried = 'This session is being continued from a previous conversation that ran out of context. The summary below covers it.'
  const codex = log('codex', 'carried', [{ type: 'session_meta', payload: { cwd: dir, originator: 'Codex Desktop', source: 'vscode' } }, { type: 'event_msg', payload: { type: 'user_message', message: carried } }, codexMessage('user', carried), codexMessage('user', '把登录页的报错改短')])
  assert.deepEqual(sessionHead('codex', codex), { cwd: dir, branch: null, title: '把登录页的报错改短' })
  const claude = log('claude-code', 'carried', [{ type: 'user', cwd: dir, entrypoint: 'cli', isCompactSummary: true, message: { content: 'A summary its client wrote.' } }, { type: 'user', cwd: dir, message: { content: carried } },
    { type: 'user', cwd: dir, message: { content: '看看这个 <pasted_content id="ab12">\nshoal: The site answered 401\n</pasted_content id="ab12"> 是什么' } }])
  assert.deepEqual(sessionHead('claude-code', claude), { cwd: dir, branch: null, title: '看看这个 是什么' })
  assert.equal(sessionHead('codex', log('codex', 'ran', [{ type: 'session_meta', payload: { cwd: dir, originator: 'codex_exec', source: 'exec' } }, codexMessage('user', 'Only reply READY')])).headless, true)
  assert.equal(sessionHead('claude-code', log('claude-code', 'ran', [{ type: 'user', cwd: dir, entrypoint: 'sdk-cli', message: { content: 'Only reply READY' } }])).headless, true)
  assert.equal(sessionHead('claude-code', log('claude-code', 'window', [{ type: 'user', cwd: dir, entrypoint: 'cli', message: { content: 'hello' } }, { type: 'user', cwd: dir, entrypoint: 'sdk-cli', message: { content: 'a turn a listener gave it later' } }])).headless, undefined)
})

test('desktop launchers with a short PATH can still run a Node-based session client', { skip: process.platform === 'win32' }, async t => {
  const { launch } = await import('../src/project.js')
  const path = process.env.PATH
  process.env.PATH = '/usr/bin:/bin'
  t.after(() => { process.env.PATH = path })
  const result = launch(['/usr/bin/env', 'node', '-e', 'process.exit(process.execPath === process.argv[1] ? 0 : 1)', process.execPath], process.cwd())
  assert.equal(result.status, 0)
  assert.equal(process.env.PATH, '/usr/bin:/bin')
})
