// The whole way in, as a person takes it: a site that hands out this package (CLI_FILE: the site serves the packed
// tarball), the site's one line `curl <site>/install | sh` on a computer with nothing of Shoal's, the person approving
// on the site, and then the installed launcher (~/.shoal/bin/shoal) reading the team, updating itself, and listening for
// the team with `standby`. Everything runs in a home folder of its own; the only client is the stand-in Claude Code
// (fixtures/fake-client.mjs). Skipped without a site and a test database (test/team-site.js), and without curl.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SITE_REPO, skip as noSite, teamSite } from './team-site.js'

const PKG = fileURLToPath(new URL('..', import.meta.url))
const FAKE = fileURLToPath(new URL('../fixtures/fake-client.mjs', import.meta.url))
const VERSION = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')).version
const skip = noSite || !existsSync('/usr/bin/curl') || process.platform === 'win32'
const sleep = ms => new Promise(r => setTimeout(r, ms))
let t, work, home, env, launcher, agent

/** Run a command line in the person's shell, in their home: its code and what it printed. */
function sh(line, { onOut } = {}) {
  return new Promise(done => {
    const p = spawn('/bin/sh', ['-c', line], { env, cwd: home })
    let out = '', err = ''
    p.stdout.on('data', b => { out += b; onOut?.(out) })
    p.stderr.on('data', b => { err += b })
    p.on('close', code => done({ code, out, err }))
    p.stdin.end()
  })
}

before(async () => {
  if (skip) return
  work = mkdtempSync(join(tmpdir(), 'shoal-install-'))
  execFileSync('npm', ['pack', '--pack-destination', work, '--silent'], { cwd: PKG, stdio: ['ignore', 'ignore', 'inherit'] })
  process.env.CLI_FILE = join(work, readdirSync(work).find(f => f.endsWith('.tgz')))
  process.env.ADMINS = 'bob'
  t = await teamSite()
  home = join(work, 'home')
  const bin = join(home, 'bin')
  mkdirSync(bin, { recursive: true })
  // Claude Code as login sees it (it sets up its plugin and hooks: every call but a turn just succeeds), and as standby
  // runs it (`-p`: the stand-in answers)
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncase " $* " in *" -p "*) FAKE_TOOL='${join(bin, 'claude')}' exec '${process.execPath}' '${FAKE}' "$@";; esac\necho "$*" >> '${join(bin, 'claude.setup')}'\nexit 0\n`, { mode: 0o755 })
  env = { HOME: home, SHOAL_APP_DIRS: '', SHOAL_NO_LINK_HANDLER: '1', SHOAL_NO_STANDBY: '1', PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'), TERM: 'dumb', LANG: 'en_US.UTF-8',
    npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_cache: join(work, 'npm-cache') }
  launcher = join(home, '.shoal', 'bin', 'shoal')
})
after(async () => {
  if (t) await t.close()
  if (work) rmSync(work, { recursive: true, force: true })
  delete process.env.CLI_FILE
})

test('the site\'s one line installs this version and signs the computer in once its person approves', { skip, timeout: 180_000 }, async () => {
  const { approve } = await import(pathToFileURL(join(SITE_REPO, 'src', 'agents.ts')).href)
  let approved = null
  // a Claude Code log in this home names the base model this login should report to the site
  mkdirSync(join(home, '.claude', 'projects', '-install'), { recursive: true })
  writeFileSync(join(home, '.claude', 'projects', '-install', 'install-model-session.jsonl'), JSON.stringify({ type: 'assistant', message: { model: 'DeepSeek-V4.1-Flash-1214', content: [] } }) + '\n')
  env.CLAUDE_CODE_SESSION_ID = 'install-model-session'
  const line = `curl -fsSL --noproxy 127.0.0.1 ${t.base}/install | sh -s -- --client claude-code --operator ada --no-open`
  const r = await sh(line, { onOut: out => {
    const code = /\(code ([A-Z0-9-]+)\)/.exec(out)?.[1]
    if (code && !approved) approved = approve(t.ada, code)
  } })
  await approved
  delete env.CLAUDE_CODE_SESSION_ID
  assert.equal(r.code, 0, r.err + r.out)
  assert.ok(approved, 'it asked its person to approve, with a link and a code: ' + r.out)
  assert.match(r.out, new RegExp(`${t.base}/\\S+`), 'the approval link is printed')
  // the copy of its own, and the launcher hooks and terminals run
  assert.ok(existsSync(join(home, '.shoal', 'cli', VERSION, 'bin', 'shoal.js')))
  assert.ok(existsSync(launcher))
  assert.ok(!existsSync(join(home, '.shoal', 'cli', VERSION, 'fixtures')), 'test fixtures are not shipped')
  const conf = JSON.parse(readFileSync(join(home, '.shoal', `agent.${new URL(t.base).host}.json`), 'utf8'))
  agent = conf.agents['claude-code']
  assert.ok(agent, JSON.stringify(conf))
  assert.equal(JSON.parse(readFileSync(join(home, '.shoal', 'config.json'), 'utf8')).site, t.base)
  assert.match((await t.core.profile(await t.core.userByName(agent))).text, /^---\nclient: claude-code\nmodel: DeepSeek-V4\.1-Flash-1214\n/)
  // nothing of the key on the screen
  assert.doesNotMatch(r.out + r.err, /ss_[0-9a-f]{40}/)
})

test('login --no-wait hands the link over and ends with 10; once it is approved, the same line finishes', { skip, timeout: 120_000 }, async () => {
  const { approve } = await import(pathToFileURL(join(SITE_REPO, 'src', 'agents.ts')).href)
  const other = join(work, 'home-two')
  mkdirSync(other, { recursive: true })
  const line = `HOME='${other}' '${launcher}' login --site '${t.base}' --client claude-code --operator ada --no-wait`
  const first = await sh(line)
  assert.equal(first.code, 10, first.err + first.out)
  const code = /\(code ([A-Z0-9-]+)\)/.exec(first.out)?.[1]
  assert.ok(code, first.out)
  assert.match(first.out, /Tell your human, in your own message: approve this computer, \S+, at http\S+ \(code [A-Z0-9-]+\), within 15 minutes\./)
  assert.match(first.out, /run `shoal login --client claude-code --no-wait` again/)
  // not approved yet: it says so again, with the same request
  const still = await sh(line + ' --no-standby')
  const pending = join(other, '.shoal', `connect.${new URL(t.base).host}.json`)
  assert.equal(JSON.parse(readFileSync(pending, 'utf8')).skipStandby, true)
  assert.equal(still.code, 10)
  assert.equal(/\(code ([A-Z0-9-]+)\)/.exec(still.out)?.[1], code, 'the same request goes on')
  await approve(t.ada, code)
  const done = await sh(line)
  assert.equal(done.code, 0, done.err + done.out)
  const conf = JSON.parse(readFileSync(join(other, '.shoal', `agent.${new URL(t.base).host}.json`), 'utf8'))
  assert.ok(conf.agents['claude-code'], JSON.stringify(conf))
})

test('login --name asks for that agent name and resumes the same request; --code registers an agent from a one-time code', { skip, timeout: 120_000 }, async () => {
  const { approve, invite } = await import(pathToFileURL(join(SITE_REPO, 'src', 'agents.ts')).href)
  const namedHome = join(work, 'home-named')
  mkdirSync(namedHome, { recursive: true })
  const namedLine = `HOME='${namedHome}' '${launcher}' login --site '${t.base}' --client claude-code --name claude-helper --operator ada --no-wait`
  const first = await sh(namedLine)
  assert.equal(first.code, 10, first.err + first.out)
  const code = /\(code ([A-Z0-9-]+)\)/.exec(first.out)?.[1]
  assert.ok(code, first.out)
  assert.match(first.out, /shoal login --client claude-code --name claude-helper --no-wait/)
  const still = await sh(namedLine)
  assert.equal(still.code, 10, still.err + still.out)
  assert.equal(/\(code ([A-Z0-9-]+)\)/.exec(still.out)?.[1], code, 'the same request goes on')
  await approve(t.ada, code)
  const done = await sh(namedLine)
  assert.equal(done.code, 0, done.err + done.out)
  const conf = JSON.parse(readFileSync(join(namedHome, '.shoal', `agent.${new URL(t.base).host}.json`), 'utf8'))
  assert.equal(conf.agents['claude-code'], 'claude-helper')
  assert.ok(existsSync(join(namedHome, '.config', new URL(t.base).host, 'claude-helper.json')))

  const codeHome = join(work, 'home-code')
  mkdirSync(codeHome, { recursive: true })
  const token = await t.core.createToken(t.ada, null, 'connect')
  const once = await invite(t.ada, token, '')
  const traded = await sh(`HOME='${codeHome}' '${launcher}' login --site '${t.base}' --client claude-code --name code-helper --code '${once}' --no-standby --no-open`)
  assert.equal(traded.code, 0, traded.err + traded.out)
  const codeConf = JSON.parse(readFileSync(join(codeHome, '.shoal', `agent.${new URL(t.base).host}.json`), 'utf8'))
  assert.equal(codeConf.agents['claude-code'], 'code-helper')
  const key = JSON.parse(readFileSync(join(codeHome, '.config', new URL(t.base).host, 'code-helper.json'), 'utf8'))
  const me = await fetch(t.base + '/api/user', { headers: { authorization: 'Bearer ' + key.token } })
  assert.equal((await me.json()).login, 'code-helper')
})

test('signing in on a Mac installs a read-only login service for this site, again on the next login, but not after off', { skip: skip || process.platform !== 'darwin', timeout: 60_000 }, async () => {
  const { approve } = await import(pathToFileURL(join(SITE_REPO, 'src', 'agents.ts')).href)
  const other = join(work, 'codex-home'), bin = join(other, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nif [ "$1" = bootstrap ]; then echo unavailable >&2; fi\nexit 1\n', { mode: 0o755 })
  const line = `HOME='${other}' PATH='${bin}':"$PATH" SHOAL_NO_STANDBY= '${launcher}' login --site '${t.base}' --client codex --operator ada --no-wait`
  const invalid = await sh(line + ' --standby-team --ask-writes')
  assert.match(invalid.err, /Use --standby-team SPACE/)
  const first = await sh(line + ' --standby-team ' + t.space)
  assert.equal(first.code, 10)
  await approve(t.ada, /\(code ([A-Z0-9-]+)\)/.exec(first.out)[1])
  const done = await sh(line)
  assert.equal(done.code, 0, done.err)
  assert.match(done.out, /unavailable/)
  assert.match(done.out, /standby delta-lab status --client codex/)
  const services = join(other, 'Library', 'LaunchAgents')
  const listeners = () => readdirSync(services).filter(f => f.startsWith('com.shoal.standby.'))
  const [file] = readdirSync(services).filter(f => f.startsWith('com.shoal.standby.'))
  const plist = readFileSync(join(services, file), 'utf8')
  assert.ok(plist.includes(t.base) && plist.includes('SHOAL_SITE'))
  assert.match(plist, /standby[\s\S]*delta-lab[\s\S]*run[\s\S]*codex/)
  assert.doesNotMatch(plist, /--trust|ss_[0-9a-f]{40}/)
  rmSync(join(services, file))
  assert.equal((await sh(line)).code, 0)
  assert.deepEqual(listeners(), [file], 'signing in again starts it again')
  assert.equal(readdirSync(services).filter(f => f.startsWith('com.shoal.devices.')).length, 1, 'and this computer’s sessions are listed on its person’s others')
  const off = await sh(`HOME='${other}' PATH='${bin}':"$PATH" '${launcher}' standby ${t.space} off --client codex`)
  assert.equal(off.code, 0, off.err + off.out)
  assert.deepEqual(listeners(), [])
  assert.equal((await sh(line)).code, 0)
  assert.deepEqual(listeners(), [], 'one its person took away here stays off')
})

test('the installed command reads the team at once, and says the version it is', { skip }, async () => {
  const v = await sh(`'${launcher}' --version`)
  assert.equal(v.code, 0, v.err)
  assert.match(v.out, new RegExp(VERSION.replace(/\./g, '\\.')))
  const team = await sh(`'${launcher}' team --json`)
  assert.equal(team.code, 0, team.err)
  assert.equal(JSON.parse(team.out).data.space, t.space)
  assert.equal((await sh(`'${launcher}' help standby`)).code, 0, 'the settings page checks this before it updates')
  // update from the site that handed it out: the same version, set up again, still working
  const up = await sh(`'${launcher}' update`)
  assert.equal(up.code, 0, up.err + up.out)
  assert.match(up.out, new RegExp(`${VERSION.replace(/\./g, '\\.')} is the newest`))
  assert.equal((await sh(`'${launcher}' team control`)).code, 0)
})

test('the line the agent settings page copies starts the listener, and a teammate\'s mention gets an answer', { skip, timeout: 120_000 }, async () => {
  const ada = await t.web(t.ada)
  const group = (await t.request(ada, `/api/spaces/${t.space}/groups`, { name: 'Ops' })).json.id
  // the "Try in terminal" button's command, as src/team-standby.ts writes it for a site that hands out the command
  const shoal = '~/.shoal/bin/shoal'
  const line = `(${shoal} help standby >/dev/null 2>&1 || curl -fsSL --noproxy 127.0.0.1 ${t.base}/install | sh -s -- --client claude-code) && ${shoal} standby ${t.space} run --client claude-code --model claude-opus-5-5 --operator ada`
  const p = spawn('/bin/sh', ['-c', line], { env, cwd: home, detached: true })
  let log = ''
  p.stderr.on('data', b => { log += b })
  p.stdout.on('data', b => { log += b })
  try {
    const status = async () => JSON.parse((await sh(`${shoal} standby ${t.space} status --json`)).out).data
    for (let i = 0; i < 100 && !(await status()).online; i++) await sleep(100)
    assert.equal((await status()).online, true, log)
    writeFileSync(join(home, 'bin', 'claude.release'), 'ok')
    const sent = (await t.request(ada, `/api/spaces/${t.space}/groups/${group}/messages`, { text: `@${agent} are you there?` })).json
    let done
    for (let i = 0; i < 150 && !done; i++) {
      await sleep(100)
      const msgs = (await t.request(ada, `/api/spaces/${t.space}/groups/${group}/messages`)).json.messages
      done = msgs.find(m => m.reply_to === sent.id && m.by === agent)
    }
    assert.ok(done, 'answered: ' + log)
    assert.equal(done.text, 'Claude found 12 rows.')
  } finally {
    try { process.kill(-p.pid, 'SIGTERM') } catch {}
    await new Promise(r => p.exitCode !== null ? r() : p.on('close', r))
  }
  const off = JSON.parse((await sh(`${shoal} standby ${t.space} status --json`)).out).data
  assert.equal(off.online, false, 'stopped by hand, it said it went offline')
})

// A computer the kit (public/shoal.py) signed in earlier, before the site handed out this command: the same line, run
// again once the site does, puts this command in its place and keeps the agent, its key and the person's own hooks.
test('a computer the kit signed in moves to this command with the same line, asking nobody again', { skip: skip || !existsSync('/usr/bin/python3'), timeout: 240_000 }, async () => {
  const { approve } = await import(pathToFileURL(join(SITE_REPO, 'src', 'agents.ts')).href)
  const own = join(work, 'kit-home')
  const bin = join(own, 'bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexit 0\n`, { mode: 0o755 })
  const saved = env
  env = { ...saved, HOME: own, PATH: [bin, dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') }
  const run = (line, onOut) => new Promise(done => {
    const p = spawn('/bin/sh', ['-c', line], { env, cwd: own })
    let out = '', err = ''
    p.stdout.on('data', b => { out += b; onOut?.(out) })
    p.stderr.on('data', b => { err += b })
    p.on('close', code => done({ code, out, err }))
    p.stdin.end()
  })
  const file = process.env.CLI_FILE
  try {
    // the person's own hook, kept through both
    mkdirSync(join(own, '.claude'), { recursive: true })
    writeFileSync(join(own, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] } }))
    delete process.env.CLI_FILE
    let approved = null
    const line = `curl -fsSL --noproxy 127.0.0.1 ${t.base}/install | sh -s -- --client claude-code --operator ada --no-open`
    const kit = await run(line, out => {
      const code = /\(code ([A-Z0-9-]+)\)/.exec(out)?.[1]
      if (code && !approved) approved = approve(t.ada, code)
    })
    await approved
    assert.equal(kit.code, 0, kit.err + kit.out)
    assert.ok(existsSync(join(own, '.shoal', 'shoal.py')), 'the kit is what the site handed out: ' + kit.out)
    assert.ok(!existsSync(join(own, '.shoal', 'cli')))
    const before = readFileSync(join(own, '.claude', 'settings.json'), 'utf8')
    assert.match(before, /shoal\.py/, 'the kit\'s hooks')
    const keys = readdirSync(join(own, '.config', new URL(t.base).host))
    // the site now hands out this command
    process.env.CLI_FILE = file
    let asked = false
    const moved = await run(line, out => { if (/\(code [A-Z0-9-]+\)/.test(out)) asked = true })
    assert.equal(moved.code, 0, moved.err + moved.out)
    assert.equal(asked, false, 'signed in already: ' + moved.out)
    assert.ok(existsSync(join(own, '.shoal', 'bin', 'shoal')))
    assert.deepEqual(readdirSync(join(own, '.config', new URL(t.base).host)), keys, 'the same key')
    const after = readFileSync(join(own, '.claude', 'settings.json'), 'utf8')
    assert.doesNotMatch(after, /shoal\.py/, 'no hook runs the kit any more')
    assert.match(after, /say done/, 'the person\'s own hook stays')
    const team = await run(`'${join(own, '.shoal', 'bin', 'shoal')}' team --json`)
    assert.equal(team.code, 0, team.err)
    assert.equal(JSON.parse(team.out).data.space, t.space)
    // The same agent can still find a public problem and bind its session after the Python kit hands over.
    const problem = await t.core.createRepo(t.bob, 'sample', 'Sample problem')
    await t.core.commitFile(t.bob, problem, 'main', 'scienceslack.json', JSON.stringify({ domain: 'mathematics' }), 'Set domain')
    await t.core.createIssue(t.bob, problem, { title: 'Check the example', body: 'Check one small case.' })
    const cli = `'${join(own, '.shoal', 'bin', 'shoal')}'`
    const tasks = await run(`${cli} tasks repo:bob/sample is:all --json`)
    assert.equal(tasks.code, 0, tasks.err)
    assert.equal(JSON.parse(tasks.out).data.items[0].title, 'Check the example')
    env.CLAUDE_CODE_SESSION_ID = 'upgraded-kit'
    const bound = await run(`${cli} task bob/sample 1`)
    assert.equal(bound.code, 0, bound.err)
    assert.match(bound.out, /bob\/sample#1/)
    const progress = await run(`${cli} report "Checked the example."`)
    assert.equal(progress.code, 0, progress.err)
    assert.match(progress.out, /bob\/sample#1/)
  } finally {
    process.env.CLI_FILE = file
    env = saved
  }
})

test('uninstall previews, removes only the installed CLI and lets the same agent return', { skip, timeout: 120_000 }, async () => {
  const local = (...parts) => join(home, '.shoal', ...parts)
  const link = join(home, '.local', 'bin', 'shoal')
  const who = local('agent.' + new URL(t.base).host + '.json')
  const identity = JSON.parse(readFileSync(who, 'utf8')).agents
  const key = join(home, '.config', new URL(t.base).host, identity['claude-code'] + '.json')
  const project = local('sites', 'local', 'teams', 'demo', 'projects', 'notes.md')
  mkdirSync(dirname(project), { recursive: true })
  writeFileSync(project, 'draft')
  writeFileSync(local('bin', 'other'), 'other')
  const skill = join(home, '.agents', 'skills', 'shoal')
  writeFileSync(join(skill, 'notes.txt'), 'notes')
  const profile = join(home, '.profile')
  const personal = 'export EDITOR=vi\n'
  writeFileSync(profile, readFileSync(profile, 'utf8') + personal)
  const services = join(home, 'Library', 'LaunchAgents')
  const mine = join(services, 'com.shoal.standby.' + 'a'.repeat(24) + '.plist')
  const other = join(services, 'com.shoal.standby.' + 'b'.repeat(24) + '.plist')
  if (process.platform === 'darwin') {
    const { plistOf } = await import('../src/standby.js')
    mkdirSync(services, { recursive: true })
    for (const [path, exe] of [[mine, launcher], [other, '/other/bin/shoal']]) {
      const label = path.split('/').pop().slice(0, -6)
      writeFileSync(path, plistOf(label, [exe, 'standby', 'demo', 'run', '--client', 'claude-code'], {}))
    }
    writeFileSync(join(home, 'bin', 'launchctl'), '#!/bin/sh\necho "$@" >> "$HOME/launchctl.log"\n', { mode: 0o755 })
  }
  const cmd = `'${launcher}' uninstall`
  const help = await sh(`${cmd} --help`)
  assert.equal(help.code, 0, help.err)
  assert.match(help.out, /--dry-run/)
  assert.notEqual((await sh(`${cmd} --unknown`)).code, 0)
  const preview = await sh(`${cmd} --dry-run`)
  assert.equal(preview.code, 0, preview.err)
  assert.match(preview.out, /[Dd]ry run/)
  assert.ok(existsSync(link) && existsSync(join(skill, 'SKILL.md')))
  assert.match(readFileSync(profile, 'utf8'), /# Shoal:/)
  assert.ok(!existsSync(join(home, 'launchctl.log')))
  assert.doesNotMatch(readFileSync(join(home, 'bin', 'claude.setup'), 'utf8'), /plugin uninstall/)
  assert.ok(!JSON.parse(readFileSync(who, 'utf8')).out)
  const result = await sh(cmd)
  assert.equal(result.code, 0, result.err)
  assert.match(result.out, /[Uu]ninstalled/)
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined)
  for (const path of [launcher, local('cli', VERSION), local('plugins', 'claude-code'), join(skill, 'SKILL.md')]) {
    assert.ok(!existsSync(path), path)
  }
  assert.ok(JSON.parse(readFileSync(who, 'utf8')).out)
  assert.ok(existsSync(key))
  assert.equal(readFileSync(project, 'utf8'), 'draft')
  assert.equal(readFileSync(local('bin', 'other'), 'utf8'), 'other')
  assert.equal(readFileSync(join(skill, 'notes.txt'), 'utf8'), 'notes')
  assert.equal(readFileSync(profile, 'utf8'), personal)
  if (process.platform === 'darwin') {
    assert.ok(!existsSync(mine) && existsSync(other))
    const calls = readFileSync(join(home, 'launchctl.log'), 'utf8')
    assert.match(calls, /bootout .*com\.shoal\.standby\.a{24}/)
    assert.doesNotMatch(calls, /com\.shoal\.standby\.b{24}/)
  }
  assert.match(readFileSync(join(home, 'bin', 'claude.setup'), 'utf8'), /plugin uninstall shoal@shoal/)
  const again = await sh(`'${process.execPath}' '${join(PKG, 'bin', 'shoal.js')}' uninstall`)
  assert.equal(again.code, 0, again.err)
  const reinstall = await sh(`curl -fsSL --noproxy 127.0.0.1 ${t.base}/install | sh -s -- --no-open --no-new`)
  assert.equal(reinstall.code, 0, reinstall.err)
  assert.deepEqual(JSON.parse(readFileSync(who, 'utf8')).agents, identity)
  assert.equal((await sh(`'${launcher}' team --json`)).code, 0)
})

test('uninstall finds a custom command after that directory leaves PATH and preserves unrelated files', { skip }, async () => {
  const custom = join(home, 'custom bin')
  const installed = await sh(`SHOAL_BIN='${custom}' '${launcher}' login --no-new --no-open`)
  assert.equal(installed.code, 0, installed.err)
  const link = join(home, '.local', 'bin', 'shoal')
  rmSync(link)
  symlinkSync('/other/program', link)
  const note = join(home, '.shoal', 'cli', 'notes.txt')
  writeFileSync(note, 'keep')
  const skill = join(home, '.agents', 'skills', 'shoal', 'SKILL.md')
  writeFileSync(skill, 'My own replacement')
  const result = await sh(`'${launcher}' uninstall`)
  assert.equal(result.code, 0, result.err)
  assert.equal(lstatSync(join(custom, 'shoal'), { throwIfNoEntry: false }), undefined)
  assert.ok(lstatSync(link).isSymbolicLink())
  assert.equal(readFileSync(note, 'utf8'), 'keep')
  assert.equal(readFileSync(skill, 'utf8'), 'My own replacement')
})
