import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./check-authors.mjs', import.meta.url))
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GITHUB_ACTIONS: '' }
const ada = 'Ada Lovelace <ada@example.com>'

test('the author check passes commits people made and fails each way a bot or an AI tool is credited', t => {
  const dir = mkdtempSync(join(tmpdir(), 'check-authors-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const git = (args, extra = {}) => execFileSync('git', args, { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' })
  const person = who => who.match(/^(.*) <(.*)>$/).slice(1)
  const commit = (message, author = ada, committer = author) => {
    const [an, ae] = person(author)
    const [cn, ce] = person(committer)
    git(['commit', '-q', '--allow-empty', '-m', message],
      { GIT_AUTHOR_NAME: an, GIT_AUTHOR_EMAIL: ae, GIT_COMMITTER_NAME: cn, GIT_COMMITTER_EMAIL: ce })
    return git(['rev-parse', '--short', 'HEAD']).trim()
  }
  const check = (range, body = '') => spawnSync(process.execPath, [script, range], { cwd: dir, env: { ...env, PR_BODY: body }, encoding: 'utf8' })

  git(['init', '-q'])
  const base = commit('First')
  commit('feat(cli): read the plan\n\nCo-authored-by: Grace Hopper <grace@example.com>')
  commit('fix(app): edited on github.com', ada, 'GitHub <noreply@github.com>')
  const good = check(`${base}..HEAD`, 'Summary\n\nReads the plan.')
  assert.equal(good.status, 0, good.stdout + good.stderr)
  assert.match(good.stdout, /2 commit\(s\) checked/)

  const bad = [
    ['feat: one\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>', ada, ada, /Co-Authored-By: Claude Opus/],
    ['feat: two\n\nCo-authored-by: Codex <noreply@openai.com>', ada, ada, /Co-authored-by: Codex/],
    ['feat: three\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)', ada, ada, /Generated with/],
    ['chore: four', 'dependabot[bot] <49699333+dependabot[bot]@users.noreply.github.com>', ada, /its author is dependabot\[bot\]/],
    ['fix: five', ada, 'Copilot <198982749+Copilot@users.noreply.github.com>', /its committer is Copilot/],
    ['fix: six', 'Cursor Agent <cursoragent@cursor.com>', ada, /its author is Cursor Agent/],
  ]
  for (const [message, author, committer, says] of bad) {
    const sha = commit(message, author, committer)
    const one = check('HEAD~1..HEAD')
    assert.equal(one.status, 1, message)
    assert.match(one.stdout, new RegExp(sha))
    assert.match(one.stdout, says)
    assert.match(one.stdout, /To fix it/)
  }
  const all = check(`${base}..HEAD`)
  assert.equal(all.status, 1)
  assert.equal(all.stdout.match(/^ {2}- [0-9a-f]+ "/gm).length, bad.length)

  const body = check('HEAD~0..HEAD', 'Summary\n\nGenerated with Codex')
  assert.equal(body.status, 1)
  assert.match(body.stdout, /the pull request's description: "Generated with Codex"/)
})
