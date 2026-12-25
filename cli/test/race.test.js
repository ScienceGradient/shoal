// A race: one task, several agents, each in a copy of the project as it stands. The person's files, index and branches
// are left alone until a result is taken, and that can be taken back. Stubs stand for Claude Code and Codex.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { briefOf, pickBaton } from '../src/baton.js'
import { parseRace } from '../src/race.js'
import { farAlong, patchRows, places, raceLines } from '../src/race-view.js'
import { plain, width } from '../src/term.js'

const cli = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))

test('what a race is asked for: who runs, the task, and what is run on each result', () => {
  assert.deepEqual(parseRace('claude codex*2 fix the rounding && npm test'), { kinds: ['claude-code', 'codex', 'codex'], task: 'fix the rounding', check: 'npm test' })
  assert.deepEqual(parseRace('make codex sessions list faster'), { kinds: [], task: 'make codex sessions list faster', check: '' })
  assert.deepEqual(parseRace('codex, claude do a && b && make check'), { kinds: ['codex', 'claude-code'], task: 'do a && b', check: 'make check' })
  assert.deepEqual(parseRace('codex'), { kinds: ['codex'], task: '', check: '' })
})

test('the lanes: only being done reaches the flag, a failed check wins nothing, and every row fits', () => {
  assert.ok(farAlong({ state: 'running', steps: 900 }) < 0.95 && farAlong({ state: 'running', steps: 3 }) < farAlong({ state: 'running', steps: 9 }))
  assert.equal(farAlong({ state: 'done' }), 1)
  const files = [{ name: 'src/很长的名字/total.js', plus: 12, minus: 3 }]
  const race = { id: 'aaaaaaaa', task: 'Fix the rounding in totals', check: 'npm test', at: 0, lanes: [
    { n: 1, kind: 'claude-code', state: 'done', files, passed: false, checked: 'not ok 1 - totals', arrived: 5000, ended: 4000, since: 0, steps: 4 },
    { n: 2, kind: 'codex', state: 'done', files, passed: true, answer: 'Rounded **once**, at the end.', arrived: 9000, ended: 8000, since: 0, steps: 9, key: 'x' },
    { n: 3, kind: 'codex', state: 'running', since: 0, steps: 2, doing: null }] }
  assert.deepEqual([...places(race)], [[2, 1]])
  for (const cols of [24, 60, 100, 200]) for (const rows of [8, 24, 60]) for (const at of [0, 1, 2]) {
    const { lines, foot } = raceLines(race, { at, sea: { tick: 3, at: new Map() } }, cols, rows, 10_000)
    assert.ok(lines.length + foot.length <= rows || rows === 8, `${cols}x${rows}: ${lines.length + foot.length}`)
    for (const l of [...lines, ...foot]) assert.ok(width(l) < cols, `${cols}: ${plain(l)}`)
  }
  const { rows, files: at } = patchRows('diff --git a/a.js b/a.js\nindex 1..2 100644\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@ function f\n-one\n+two\ndiff --git a/new b/new\nnew file mode 100644\n@@ -0,0 +1 @@\n+x\n', 60)
  assert.deepEqual(rows.map(plain).map(r => r.trim()).filter(Boolean).slice(0, 4), ['▌a.js', '1  function f', '- one', '+ two'])
  assert.equal(at.length, 2)
})

test('a race from start to finish', { skip: process.platform === 'win32', timeout: 60_000 }, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'shoal-race-'))), work = join(home, 'work'), bin = join(home, '.local', 'bin')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  for (const d of [join(work, 'node_modules', 'dep'), bin]) mkdirSync(d, { recursive: true })
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, SHOAL_LANG: 'en', GIT_CONFIG_GLOBAL: '/dev/null' }
  const git = (...args) => execFileSync('git', args, { cwd: work, env, encoding: 'utf8' }).trim()
  // each stub changes the total its own way; "slow" waits for a word, "nothing" changes nothing
  const act = (word, said) => `#!/bin/sh
[ "$1" = --version ] && echo 1.0 && exit 0
in=$(cat); echo "${word} $* :: $PWD :: $in" >> '${home}/runs'
case "$in" in *slow*) [ ${word} = codex ] && while [ ! -e '${home}/go' ]; do sleep 0.1; done;; esac
[ -e node_modules/dep/index ] && echo yes > installed
if [ ${word} = codex ]; then d="$HOME/.codex/sessions/2026/12/22"; mkdir -p "$d"
printf '%s\\n' '{"type":"session_meta","payload":{"cwd":"'"$PWD"'"}}' '{"type":"response_item","timestamp":"2026-12-22T10:00:01.000Z","payload":{"type":"web_search_call"}}' > "$d/rollout-2026-12-22T10-00-00-$(printf %08x $$)-0000-4000-8000-000000000000.jsonl"; fi
echo ${word} > total; echo new > "${word} file"
${said}
`
  writeFileSync(join(bin, 'claude'), act('claude', `printf '%s' '{"type":"result","subtype":"success","is_error":false,"result":"Claude rounded once"}'`), { mode: 0o755 })
  writeFileSync(join(bin, 'codex'), act('codex', `printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Codex rounded once"}}' '{"type":"turn.completed"}'`), { mode: 0o755 })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(work, 'total'), 'one\n'); writeFileSync(join(work, 'other'), 'a\n'); writeFileSync(join(work, '.gitignore'), 'node_modules\ninstalled\n.env\n')
  writeFileSync(join(work, 'node_modules', 'dep', 'index'), 'x'); writeFileSync(join(work, '.env'), 'KEY=1')
  git('add', '-A'); git('-c', 'user.name=a', '-c', 'user.email=a@b', 'commit', '-qm', 'one')
  // not committed yet: a change that is staged, one that is not, and a new file
  writeFileSync(join(work, 'other'), 'b\n'); git('add', 'other'); writeFileSync(join(work, 'other'), 'c\n'); writeFileSync(join(work, 'draft'), 'mine\n')
  const before = git('status', '--porcelain'), refs = git('for-each-ref')

  const run = (...args) => new Promise(done => {
    const p = spawn(process.execPath, [cli, 'race', ...args, '--json'], { cwd: work, env })
    let out = ''
    p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { out += b })
    p.on('close', () => { try { done(JSON.parse(out)) } catch { assert.fail(out) } })
  })
  const until = async (id, ok) => { for (let i = 0; i < 150; i++) { const r = (await run('status', id)).data; if (ok(r)) return r; await new Promise(r => setTimeout(r, 100)) } assert.fail(JSON.stringify((await run('status', id)).data)) }
  const over = r => r.lanes.every(l => ['done', 'failed', 'stopped'].includes(l.state))

  const { data: { id } } = await run('fix the total && grep -q codex total')
  const r = await until(id, over)
  assert.deepEqual(r.lanes.map(l => [l.kind, l.state, l.passed]), [['claude-code', 'done', false], ['codex', 'done', true]])
  assert.equal(r.lanes[1].answer, 'Codex rounded once')
  assert.deepEqual([r.lanes[1].steps, r.lanes[1].trail.map(s => s.doing.act)], [1, ['web']], 'what it did, from its own log'); assert.ok(r.lanes[1].key)
  assert.deepEqual(r.lanes[1].files.map(f => f.name).sort(), ['codex file', 'total'], 'only what it changed, not what was changed before')
  assert.equal(git('status', '--porcelain'), before); assert.equal(git('for-each-ref'), refs)
  assert.equal(readFileSync(join(work, 'total'), 'utf8'), 'one\n')
  const copy = join(home, '.shoal', 'race', id, 'copy', '2')
  assert.equal(readFileSync(join(copy, 'other'), 'utf8') + readFileSync(join(copy, 'draft'), 'utf8'), 'c\nmine\n', 'it began from the project as it stood')
  assert.ok(!existsSync(join(copy, '.env')), 'what git ignores stays home')
  if (process.platform === 'darwin') assert.ok(existsSync(join(copy, 'installed')), 'what was installed came along')
  assert.match(readFileSync(join(home, 'runs'), 'utf8'), /claude -p --permission-mode acceptEdits .*--session-id [0-9a-f-]{36}.*:: fix the total/)

  // taken, and taken back
  assert.deepEqual((await run('take', id, '2')).data.taken, 2)
  assert.equal(readFileSync(join(work, 'total'), 'utf8'), 'codex\n'); assert.equal(readFileSync(join(work, 'codex file'), 'utf8'), 'new\n')
  assert.equal(readFileSync(join(work, 'other'), 'utf8'), 'c\n'); assert.ok(git('status', '--porcelain').includes('MM other'), 'what was staged is staged still')
  assert.equal(git('worktree', 'list').split('\n').length, 1, 'the copies are gone')
  assert.equal((await run('take', id, '1')).error.type, 'invalid')
  assert.equal((await run('undo', id)).ok, true)
  assert.equal(git('status', '--porcelain'), before); assert.equal(readFileSync(join(work, 'total'), 'utf8'), 'one\n')

  // the person's own file moved on meanwhile: nothing is touched
  writeFileSync(join(work, 'total'), 'two\n')
  const clash = await run('take', id, '2')
  assert.equal(clash.error.type, 'conflict'); assert.match(clash.error.message, /nothing was touched/)
  assert.equal(readFileSync(join(work, 'total'), 'utf8'), 'two\n'); assert.ok(!existsSync(join(work, 'codex file')))
  writeFileSync(join(work, 'total'), 'one\n')

  // one is taken while the other is at work: that one is stopped
  const slow = (await run('codex claude', 'slow work')).data
  await until(slow.id, r => r.lanes[1].state === 'done' && r.lanes[0].state === 'running')
  assert.equal((await run('take', slow.id, '2')).data.taken, 2)
  assert.equal((await run('status', slow.id)).data.lanes[0].state, 'stopped')
  assert.equal(readFileSync(join(work, 'total'), 'utf8'), 'claude\n')
  assert.equal(git('worktree', 'list').split('\n').length, 1)

  // dropped half way, and outside git
  const gone = (await run('slow', 'again')).data
  await until(gone.id, r => r.lanes[1].state === 'running')
  assert.equal((await run('stop', gone.id)).ok, true)
  assert.equal(git('worktree', 'list').split('\n').length, 1); assert.deepEqual(readdirSync(join(home, '.shoal', 'race', gone.id, 'copy')), [])
  assert.equal(git('for-each-ref'), refs)
  rmSync(join(work, '.git'), { recursive: true })
  assert.match((await run('anything')).error.message, /needs a git project/)
})

test('the baton: what the next one is told', () => {
  const user = text => ({ kind: 'user', text }), said = text => ({ kind: 'assistant', text })
  const text = briefOf({ kind: 'claude-code', title: 'Fix totals', branch: 'fix/totals', log: '/logs/a.jsonl', status: ' M src/total.js',
    events: [user('Fix the rounding'), said('Looking'), user('Only in totals, please'), said('Moved it to the end.'), said('Two tests still fail.')] })
  assert.match(text, /take over from Claude Code/); assert.match(text, /1\. Fix the rounding\n2\. Only in totals, please/)
  assert.match(text, /Moved it to the end\.\n\nTwo tests still fail\./); assert.ok(!text.includes('Looking'), 'only what was said since the last word of the person')
  assert.match(text, /on branch fix\/totals[\s\S]* M src\/total\.js/); assert.match(text, /\/logs\/a\.jsonl/)
  assert.ok(!briefOf({ kind: 'codex', events: [user('use ghp_' + 'a1B2'.repeat(9))] }).includes('a1B2a1B2'), 'no secret goes along')
  const long = briefOf({ kind: 'codex', events: [user('FIRST ' + 'x'.repeat(4000)), ...Array.from({ length: 80 }, (_, i) => user(`step ${i} ` + 'y'.repeat(400))), user('LAST ' + 'z'.repeat(4000))] })
  assert.ok(long.length < 14_000 && long.includes('FIRST') && long.includes('LAST') && /more in between/.test(long), String(long.length))
  const a = { kind: 'codex', key: 1 }, b = { kind: 'claude-code', key: 2 }
  assert.deepEqual(pickBaton([], [a, b]), { from: a, to: 'claude-code' }); assert.deepEqual(pickBaton(['codex'], [a, b]), { from: b, to: 'codex' })
  assert.deepEqual(pickBaton(['2'], [a, b]), { from: b, to: 'codex' }); assert.equal(pickBaton(['now'], [a, b]), null); assert.equal(pickBaton(['9'], [a, b]), null)
})
