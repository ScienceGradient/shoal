// The default branch's tip is read fresh. A project's row is kept a few seconds (db.ts briefly), and the push hook,
// another process, moves head_sha without this process knowing: what is decided from the tip right after a push (rules
// approved at the new commit) refused it as "not on the default branch" for up to five seconds.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-tip-'))
const core = await import('../src/core.ts')
const { isPostgres } = await import('../src/db.ts')

test('the tip a push moved in another process is the tip read next, while the project row is still kept', async t => {
  if (isPostgres) return t.skip('the other process is a second SQLite connection here')
  const ada = (await core.signup('ada', 'a long password for ada'))!
  const repo = (await core.createRepo(ada, 'tips'))!
  await core.repoById(repo.id) // kept now, for a few seconds
  const other = new DatabaseSync(join(process.env.DATA_DIR!, 'db.sqlite'))
  other.prepare('UPDATE repos SET head_sha = ? WHERE id = ?').run('f'.repeat(40), repo.id)
  other.close()
  assert.equal((await core.repoById(repo.id))!.head_sha, null, 'the kept row has not heard of the push (as designed)')
  assert.equal(await core.defaultTip(repo), 'f'.repeat(40), 'the tip is read fresh')
})
