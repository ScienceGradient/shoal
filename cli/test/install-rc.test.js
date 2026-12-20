// Where no folder on the PATH could take `shoal`, the installer tells the shell's profiles about ~/.local/bin: the
// interactive one for terminals, and the login one for the `zsh -lc` an agent's client runs commands in (Codex), which
// never reads .zshrc. Each once.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'shoal-rc-'))
process.env.HOME = home
delete process.env.SHOAL_HOME
const { addToRc } = await import('../src/install.js')
const bin = join(home, '.local', 'bin')

test('zsh: .zshrc and .zprofile both learn of ~/.local/bin, once', () => {
  writeFileSync(join(home, '.zprofile'), 'eval "$(/opt/homebrew/bin/brew shellenv)"\n')
  const said = addToRc(bin, 'zsh')
  assert.match(said[0], /in ~\/\.zshrc and ~\/\.zprofile/)
  for (const f of ['.zshrc', '.zprofile']) assert.equal(readFileSync(join(home, f), 'utf8').match(/\.local\/bin/g).length, 1, f)
  assert.match(readFileSync(join(home, '.zprofile'), 'utf8'), /^eval "\$\(\/opt\/homebrew\/bin\/brew shellenv\)"\n/)
  assert.match(addToRc(bin, 'zsh')[0], /Open a new terminal/)
  for (const f of ['.zshrc', '.zprofile']) assert.equal(readFileSync(join(home, f), 'utf8').match(/\.local\/bin/g).length, 1, f)
})

test('bash: .bashrc where there is one, and the login profile', () => {
  writeFileSync(join(home, '.bashrc'), '')
  writeFileSync(join(home, '.bash_profile'), '')
  assert.match(addToRc(bin, 'bash')[0], /\.bashrc and ~\/\.bash_profile/)
  assert.ok(!readFileSync(join(home, '.profile'), { encoding: 'utf8', flag: 'a+' }).includes('.local/bin'), 'not .profile beside .bash_profile')
})

test('on this terminal\'s PATH already (through .zshrc): only the login profile is written, and said', () => {
  rmSync(join(home, '.zprofile'), { force: true })
  const said = addToRc(bin, 'zsh', true)
  assert.match(said[0], /to ~\/\.zprofile too: .*login shell \(Codex\)/)
  assert.equal(readFileSync(join(home, '.zshrc'), 'utf8').match(/\.local\/bin/g).length, 1, '.zshrc as it was')
  assert.match(readFileSync(join(home, '.zprofile'), 'utf8'), /\.local\/bin/)
  assert.deepEqual(addToRc(bin, 'zsh', true), [], 'nothing to say the second time')
})

test('another folder, or fish, is left alone', () => {
  assert.deepEqual(addToRc(join(home, 'bin'), 'zsh'), [])
  assert.deepEqual(addToRc(bin, 'fish'), [])
})
