import assert from 'node:assert/strict'
import test from 'node:test'
import { CLIENTS } from '../src/clients.js'
import { fallbackUnit, receipt, turnArgs } from '../src/harness-run.js'

test('each registered harness receives the task as one argument', () => {
  const prompt = 'Read this task\nand show your work.'
  for (const { id } of CLIENTS) {
    for (const selecting of [true, false]) {
      const args = turnArgs(id, prompt, selecting)
      assert.equal(args.at(-1), prompt, id)
      assert.ok(args.length > 1, id)
    }
  }
})

test('token receivers reject missing receipts and call receivers preserve unknown usage', () => {
  for (const { id } of CLIENTS) {
    if (fallbackUnit(id) === 'tokens') {
      assert.throws(() => receipt(id, ''), undefined, id)
    } else {
      assert.equal(receipt(id, '').tokens, null, id)
    }
  }
})
