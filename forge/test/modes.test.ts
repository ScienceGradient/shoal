// A file read from disk keeps its executable bit in the tree it is written into, as a job's compiled solver must;
// content given directly is a plain file.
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
  const bin = join(dir, 'solver.bin'), txt = join(dir, 'notes.txt')
  writeFileSync(bin, 'x')
  chmodSync(bin, 0o755)
  writeFileSync(txt, 'y')
  const tree = await treeWithFiles(dir, null, [{ path: 'r/solver.bin', from: bin }, { path: 'r/notes.txt', from: txt }, { path: 'r/a.md', content: 'z' }])
  const ls = execFileSync('git', ['--git-dir', dir, 'ls-tree', '-r', tree], { encoding: 'utf8' })
  assert.match(ls, /^100755 blob \w+\tr\/solver\.bin$/m)
  assert.match(ls, /^100644 blob \w+\tr\/notes\.txt$/m)
  assert.match(ls, /^100644 blob \w+\tr\/a\.md$/m)
})
