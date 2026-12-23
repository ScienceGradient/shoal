// What was said in a person's earlier sessions, on both of their computers: found by words, each computer looking through
// its own, then asked, by a copy that leaves the session as it was. Stubs stand for Codex and Claude Code.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripVTControlCharacters as strip } from 'node:util'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { skip, teamSite } from './team-site.js'

const cli = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

test('an earlier session on any computer is found by what was said in it, and asked', { skip: skip || process.platform === 'win32', timeout: 90_000 }, async t => {
  const s = await teamSite(), running = []
  t.after(async () => { for (const p of running) p.kill('SIGKILL'); await s.close() })
  const host = new URL(s.base).host
  const home = async signedIn => {
    const h = s.home('ada-bot', 'codex'), bin = join(h, '.local', 'bin')
    if (signedIn) writeFileSync(join(h, '.shoal', `person.${host}.json`), JSON.stringify({ login: 'ada', session: (await s.web(s.ada)).cookie.split('=')[1], cookie: 'ss_session', expires_at: new Date(Date.now() + 864e5).toISOString(), site: s.base }), { mode: 0o600 })
    mkdirSync(bin, { recursive: true })
    for (const [name, answer] of [['codex', `printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Because the gateway drops the first two"}}' '{"type":"turn.completed"}'`],
      ['claude', `echo '{"type":"result","subtype":"success","is_error":false,"result":"WebP halves it","session_id":"${uuid(99)}"}'`]])
      writeFileSync(join(bin, name), `#!/bin/sh\n[ "$1" = agents ] && echo '[]' && exit 0\n[ "$1" = --version ] && echo "1.0" && exit 0\nin=$(cat)\necho "${name} $* @ $(pwd) :: $in" >> '${h}/runs'\n${answer}\n`, { mode: 0o755 })
    return h
  }
  const codex = (h, n, cwd, said) => {
    const d = join(h, '.codex', 'sessions', '2026', '12', '01'), log = join(d, `rollout-2026-12-01T00-00-00-${uuid(n)}.jsonl`)
    mkdirSync(d, { recursive: true })
    writeFileSync(log, [{ type: 'session_meta', payload: { id: uuid(n), cwd } }, { payload: { type: 'user_message', message: said[0][1] } },
      ...said.map(([role, text]) => ({ timestamp: '2026-12-01T00:00:00Z', type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } }))].map(x => JSON.stringify(x) + '\n').join(''))
    return log
  }
  const claude = (h, n, cwd, lines) => {
    const d = join(h, '.claude', 'projects', '-site')
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, uuid(n) + '.jsonl'), lines.map(([type, content]) => JSON.stringify({ type, sessionId: uuid(n), cwd, timestamp: '2026-12-02T00:00:00Z', message: { role: type, content } }) + '\n').join(''))
  }
  const mini = await home(true), air = await home(true), site = join(mini, 'site')
  mkdirSync(site); mkdirSync(join(air, 'notes'))
  const log = codex(mini, 1, site, [['user', 'Retry a failed upload'], ['assistant', 'The Upload is retried three times, with token=sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345 in the header.']])
  codex(mini, 2, join(site, 'gone-worktree'), [['user', '首页图片太大'], ['assistant', '改成 WebP 之后小了一半']])
  claude(air, 3, join(air, 'notes'), [['user', 'Write down why upload is slow'], ['user', [{ type: 'tool_result', tool_use_id: 'x', content: 'zebra' }]], ['assistant', [{ type: 'text', text: 'Written: retried on the client.' }]]])
  const run = (h, args, env = {}) => new Promise(done => {
    const p = spawn(process.execPath, [cli, ...args], { env: { HOME: h, PATH: '/usr/bin:/bin', SHOAL_LANG: 'en', ...env } })
    let out = '', err = ''
    p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { err += b }); p.stdin.end()
    p.on('close', code => done({ code, out, err })); running.push(p)
  })
  const json = async (h, args, env) => { const r = await run(h, [...args, '--json'], env); try { return { code: r.code, ...JSON.parse(r.out || r.err) } } catch { assert.fail(r.out + r.err) } }
  const until = async (f, why) => { for (let i = 0; i < 150; i++) { const v = await f(); if (v) return v; await new Promise(r => setTimeout(r, 100)) } assert.fail('not in time: ' + why) }
  const runs = h => (existsSync(join(h, 'runs')) ? readFileSync(join(h, 'runs'), 'utf8') : '')
  const file = join(mini, '.shoal', `device.${host}.json`), allow = open => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), open }))
  run(mini, ['devices', 'run'])
  const seen = async open => (await json(air, ['dispatch', 'list'])).data.filter(x => x.open === open).length === 2
  await until(() => seen(false), 'not listed')

  // shut: said, not passed over
  const alone = await json(air, ['recall', 'upload'])
  assert.deepEqual(alone.data.hits.map(h => h.title), ['Write down why upload is slow'])
  assert.deepEqual(alone.data.unheard.map(u => u.why), ['shut'])

  // to read is enough to be found and asked, with no tools
  allow('read-only')
  await until(() => seen(true), 'not open')
  const both = await json(air, ['recall', 'UPLOAD', 'retried'])
  assert.deepEqual(both.data.hits.map(h => h.title).sort(), ['Retry a failed upload', 'Write down why upload is slow'])
  const far = both.data.hits.find(h => !h.here)
  assert.match(far.lines[0].text, /retried three times/)
  assert.doesNotMatch(JSON.stringify(both), /sk-ant/, 'a key is not sent')
  assert.equal((await json(air, ['recall', 'zebra'])).data.hits.length, 0, 'what a tool returned is not what was said')
  assert.equal((await json(air, ['recall', 'upload', '--here'], { CLAUDE_CODE_SESSION_ID: uuid(3) })).data.hits.length, 0, 'not the session that asks')
  assert.match((await run(air, ['recall', 'WebP', '小了'])).out, /gone-worktree · 首页图片太大 · Codex[^]*agent: 改成 WebP 之后小了一半[^]*shoal consult [0-9a-f]{8}/)

  const before = readFileSync(log, 'utf8'), got = await json(air, ['consult', far.session, 'why three times?'])
  assert.equal(got.data.answer, 'Because the gateway drops the first two', JSON.stringify(got))
  assert.match(runs(mini), new RegExp(`codex --sandbox read-only exec fork ${uuid(1)} --ephemeral .*--disable shell_tool.* :: why three times\\?`))
  assert.equal(readFileSync(log, 'utf8'), before)
  assert.match((await json(air, ['dispatch', far.session, 'change it'])).data.why, /read, not write/, 'asking is not doing')

  // one whose worktree is gone, from the nearest folder there is; with leave to write, it may read files
  allow(true)
  assert.equal((await json(air, ['consult', '首页图片太大', 'and then?'])).data.state, 'done')
  const second = runs(mini).split('\n').find(l => l.includes('and then?') || l.includes(uuid(2)))
  assert.match(second, /\/site ::/); assert.doesNotMatch(second, /shell_tool/)

  // one of this computer's own, with nobody signed in as themself
  const lone = await home(false)
  mkdirSync(join(lone, 'notes')); claude(lone, 4, join(lone, 'notes'), [['user', 'Shrink the pictures'], ['assistant', [{ type: 'text', text: 'WebP it is.' }]]])
  const own = await run(lone, ['recall', 'webp'])
  assert.match(own.out, /Shrink the pictures[^]*Only this computer was looked through/)
  assert.equal((await json(lone, ['consult', 'pictures', 'what did we choose?'])).data.answer, 'WebP halves it')
  assert.match(runs(lone), new RegExp(`claude -p --resume ${uuid(4)} --fork-session --no-session-persistence --restricted --strict-mcp-config --tools Read,Grep,Glob --output-format json @ .*/notes :: what did we choose`))
  assert.equal((await json(lone, ['consult', 'nothing-like-it', 'x'])).error.type, 'auth')
})

test('what recall found, on the screen, in either language', async () => {
  const { useLang } = await import('../src/lang.js'), { recallLines } = await import('../src/shell.js'), { snippet } = await import('../src/recall.js')
  const now = Date.UTC(2026, 11, 22), r = { words: ['webp', '图'], held: 1, more: 3, partly: false, hits: [{ ref: 'a'.repeat(64), kind: 'codex', project: 'site', title: 'Pictures', device: 'mini', at: now - 7200_000, lines: [{ role: 'user', text: 'use WebP' }] }], unheard: [{ device: 'air', why: 'away' }] }
  try {
    useLang('en')
    assert.deepEqual(recallLines(r, 100, now).map(strip), ['No session holds all of these words; these hold 1 of 2.', ' 1 Pictures mini · site · Codex · 2h ago', '     you: use WebP', '  /recall <number> asks one of them · 3 more: add a word', '  air is away: not looked through'])
    useLang('zh')
    assert.match(strip(recallLines({ ...r, hits: [] }, 100, now)[0]), /^以前的会话里没有“webp 图”/)
  } finally { useLang('en') }
  assert.equal(snippet('x '.repeat(300) + 'the needle ' + 'y '.repeat(300), ['needle'], 60).length, 62)
})
