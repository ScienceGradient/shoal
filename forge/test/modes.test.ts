// A file read from disk keeps its executable bit in the tree it is written into, as a job's compiled solver must;
// content given directly is a plain file. Windows keeps no executable bit, so there a file that starts as a program is
// one: a #! line, or an ELF header.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { treeWithFiles } from '../src/git.ts'

test('a file read from disk keeps its executable bit in the tree; content given directly is a plain file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-modes-'))
  execFileSync('git', ['init', '-q', '--bare', dir])
  const script = join(dir, 'run.sh'), bin = join(dir, 'solver.bin'), txt = join(dir, 'notes.txt')
  writeFileSync(script, '#!/bin/sh\necho 1\n')
  writeFileSync(bin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]))
  for (const p of [script, bin]) chmodSync(p, 0o755)
  writeFileSync(txt, 'y')
  const tree = await treeWithFiles(dir, null, [{ path: 'r/run.sh', from: script }, { path: 'r/solver.bin', from: bin }, { path: 'r/notes.txt', from: txt }, { path: 'r/a.md', content: '#!/bin/sh\n' }])
  const ls = execFileSync('git', ['--git-dir', dir, 'ls-tree', '-r', tree], { encoding: 'utf8' })
  assert.match(ls, /^100755 blob \w+\tr\/run\.sh$/m)
  assert.match(ls, /^100755 blob \w+\tr\/solver\.bin$/m)
  assert.match(ls, /^100644 blob \w+\tr\/notes\.txt$/m)
  assert.match(ls, /^100644 blob \w+\tr\/a\.md$/m, 'content given directly is a plain file, whatever it starts with')
})

test('elsewhere the bit is the file’s own: a script without it stays a plain file, a binary with it is a program', { skip: process.platform === 'win32' && 'Windows keeps no executable bit; there what a file starts with decides' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-modes-'))
  execFileSync('git', ['init', '-q', '--bare', dir])
  const script = join(dir, 'plain.sh'), bin = join(dir, 'solver')
  writeFileSync(script, '#!/bin/sh\n')
  writeFileSync(bin, 'x')
  chmodSync(bin, 0o755)
  const tree = await treeWithFiles(dir, null, [{ path: 'plain.sh', from: script }, { path: 'solver', from: bin }])
  const ls = execFileSync('git', ['--git-dir', dir, 'ls-tree', '-r', tree], { encoding: 'utf8' })
  assert.match(ls, /^100644 blob \w+\tplain\.sh$/m)
  assert.match(ls, /^100755 blob \w+\tsolver$/m)
})
