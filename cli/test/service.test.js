// A login service put in place again while the old one is still leaving: launchctl refuses it for a moment.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const mac = process.platform === 'darwin'
test('a service put in place again waits for the old one to be gone, and a refusal of a first one is said at once', { skip: !mac }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'shoal-service-')), bin = join(home, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'launchctl'), `#!/bin/sh
echo "$1" >> "${home}/calls"
case $1 in
  print) [ -f "${home}/loaded" ] ;;
  bootout) rm -f "${home}/loaded" ;;
  bootstrap) [ "$(grep -c bootstrap "${home}/calls")" -gt 3 ] || { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; } ;;
esac
`)
  chmodSync(join(bin, 'launchctl'), 0o755)
  Object.assign(process.env, { HOME: home, SHOAL_HOME: join(home, '.shoal'), PATH: `${bin}:${process.env.PATH}` })
  try {
    const { loadService } = await import('../src/standby.js')
    assert.throws(() => loadService('com.shoal.devices.test', ['/bin/true'], {}), /could not load the service/)
    const calls = () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n')
    assert.equal(calls().filter(c => c === 'bootstrap').length, 1)
    writeFileSync(join(home, 'loaded'), '')
    loadService('com.shoal.devices.test', ['/bin/true', 'newer'], {})
    assert.equal(calls().filter(c => c === 'bootstrap').length, 4)
  } finally { rmSync(home, { recursive: true, force: true }) }
})
