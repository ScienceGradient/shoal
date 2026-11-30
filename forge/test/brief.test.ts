// A row kept briefly (db.ts briefly: an account, a project) and a transaction. On SQLite a read from outside a
// transaction waits for it to end. Such a read, kept while it waited, was handed to the transaction itself when it
// asked for the same row: the transaction waited for the read and the read for the transaction, and every request
// after them waited too.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-brief-'))
const core = await import('../src/core.ts')
const { run, transaction } = await import('../src/db.ts')

const within = <T>(ms: number, p: Promise<T>, what: string) =>
  Promise.race([p, new Promise<never>((_, no) => setTimeout(() => no(new Error(`${what}: still waiting after ${ms} ms`)), ms).unref())])

test('a transaction reads a kept row for itself, past a read from outside that waits for the transaction', async () => {
  const ada = (await core.signup('ada', 'a long password for ada'))!
  let open!: () => void
  const gate = new Promise<void>(r => { open = r })
  let began!: () => void
  const inside = new Promise<void>(r => { began = r })
  // the transaction starts, then waits at the gate while someone outside it asks for the same account
  const tx = transaction(async () => {
    await run('UPDATE users SET bio = ? WHERE id = ?', 'changed inside', ada.id)
    began()
    await gate
    return (await core.userByName('ada'))!.bio
  })
  await inside
  const outside = core.userByName('ada') // from outside: on SQLite it waits for the transaction; on PostgreSQL it reads at once
  open()
  assert.equal(await within(3000, tx, 'the transaction'), 'changed inside', 'the transaction reads its own write, and ends')
  assert.equal((await within(3000, outside, 'the read from outside'))!.name, 'ada')
  assert.equal((await core.userByName('ada'))!.bio, 'changed inside', 'and afterwards everyone reads what it committed')
})

test('what a transaction read and then rolled back is not kept for the next reader', async () => {
  const ada = (await core.userByName('ada'))!
  await assert.rejects(transaction(async () => {
    await run('UPDATE users SET bio = ? WHERE id = ?', 'never committed', ada.id)
    assert.equal((await core.userById(ada.id))!.bio, 'never committed')
    throw new Error('rolled back')
  }), /rolled back/)
  assert.equal((await core.userById(ada.id))!.bio, 'changed inside')
})
