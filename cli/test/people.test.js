// spaces, who, read, join and decline against a real local Shoal site (test/team-site.js): the space `delta-lab` with
// ada and bob, each with an agent. Every command runs as a process, in a home folder of its own, as an agent's
// session would run it. Skipped without a site with team spaces and a test database.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { skip, teamSite } from './team-site.js'

const CLI = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
let t, general, adaHome, bobHome

function shoal(home, args, { env = {} } = {}) {
  return new Promise(done => {
    const p = spawn(process.execPath, [CLI, ...args], { env: { HOME: home, SHOAL_APP_DIRS: '', PATH: '/usr/bin:/bin', TERM: 'dumb', SHOAL_NO_LINK_HANDLER: '1', SHOAL_LANG: 'en', ...env }, cwd: home })
    let out = '', err = ''
    p.stdout.on('data', b => { out += b }); p.stderr.on('data', b => { err += b })
    p.on('close', code => done({ code, out, err }))
    p.stdin.end('')
  })
}
const okJson = r => { assert.equal(r.code, 0, r.err); const j = JSON.parse(r.out); assert.equal(j.ok, true); return j.data }
const errJson = (r, code, type) => {
  assert.equal(r.code, code, `exit ${r.code}: ${r.err}${r.out}`)
  const j = JSON.parse(r.err)
  assert.equal(j.error.type, type, JSON.stringify(j.error))
  return j.error
}

before(async () => {
  if (skip) return
  t = await teamSite()
  general = (await t.request(await t.web(t.ada), '/api/spaces/delta-lab/groups', { name: 'General' })).json
  adaHome = t.home('ada-bot')
  bobHome = t.home('bob-bot', 'codex')
})
after(async () => { if (t) await t.close() })

test('who says who is here: a person on the site or at a client, an agent idle, busy or offline, and never an escape code', { skip }, async () => {
  const bobBot = await t.core.userByName('bob-bot'), now = Date.now()
  // neither person has used the site for an hour (ada made the group in a browser a moment ago: that showed her here)
  await t.db.run('UPDATE users SET seen_at = ? WHERE id IN (?, ?)', now - 3600_000, t.bob.id, t.ada.id)
  let w = okJson(await shoal(adaHome, ['who', '--json']))
  assert.equal(w.space, 'delta-lab')
  const you = w.people.find(p => p.login === 'ada')
  assert.equal(you.you, true, 'an agent answers as its person')
  assert.equal(you.online, false, 'an agent that asks is not its person at the site')
  assert.deepEqual(w.people.find(p => p.login === 'bob'), { login: 'bob', name: null, role: 'member', online: false, via: null, client: null, seen_at: w.people.find(p => p.login === 'bob').seen_at, personal_agent: false, you: false })
  assert.deepEqual(w.agents.map(a => `${a.name}:${a.state}`).sort(), ['ada-bot:offline', 'bob-bot:offline'])

  // ada has the site open; bob's session is at work in Codex: bob is here, at that client, and his agent is busy
  await t.db.run('UPDATE users SET seen_at = ? WHERE id = ?', now, t.ada.id)
  await t.db.run(`INSERT INTO agent_sessions (user_id, session, client, state, started_at, at, task) VALUES (?, 's-1', 'codex', 'working', ?, ?, 'delta-lab/secret#7')`, bobBot.id, now, now)
  // ada's agent listens for the team, with nothing in hand
  const adaBot = await t.core.userByName('ada-bot')
  await t.db.run(`INSERT INTO team_listeners (org_id, agent_id, worker, client, since_id, seen_at, kit) VALUES (?, ?, 'w-test-1234567890', 'claude-code', 0, ?, '45')`, t.org.id, adaBot.id, now)
  await t.db.run('INSERT INTO team_personal (org_id, owner_id, agent_id, client) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', t.org.id, t.bob.id, bobBot.id, 'codex')
  w = okJson(await shoal(adaHome, ['who', 'delta-lab', '--json']))
  const bob = w.people.find(p => p.login === 'bob')
  assert.equal(w.people.find(p => p.login === 'ada').via, 'site')
  assert.equal(`${bob.online}:${bob.via}:${bob.client}:${bob.personal_agent}`, 'true:session:codex:true')
  assert.deepEqual(w.agents.map(a => `${a.name}:${a.state}:${a.client}`).sort(), ['ada-bot:idle:claude-code', 'bob-bot:busy:codex'])
  assert.doesNotMatch(JSON.stringify(w), /secret/, 'what a session works on stays its party’s')

  const text = await shoal(adaHome, ['who'])
  assert.equal(text.code, 0, text.err)
  assert.match(text.out, /^delta-lab · 2 of 2 people here · 2 agents up\n/)
  assert.match(text.out, /● bob\s+here · Codex running/)
  assert.match(text.out, /◆ bob-bot\s+busy · of @bob · Codex/)
  assert.match(text.out, /◆ ada-bot\s+idle · of @ada · Claude Code/)
  assert.doesNotMatch(text.out, /\x1b/, 'an agent reads words, never colour')

  // how much is left of a plan: numbers, plan and computer for the agent's own person, three steps for everyone else
  for (const id of [bobBot.id, adaBot.id]) await t.db.run('INSERT INTO shifts (user_id, plan, account, windows, seen_at) VALUES (?, ?, ?, ?, ?)', id, 'Claude Max', 'work', JSON.stringify([{ name: '5h', used: 62, resets_at: now + 3600_000 }]), now)
  w = okJson(await shoal(adaHome, ['who', '--json']))
  assert.deepEqual(w.agents.find(a => a.name === 'bob-bot').quota, { left: 'some', reported_at: now })
  assert.ok(!('device' in w.agents.find(a => a.name === 'bob-bot')))
  assert.deepEqual(w.agents.find(a => a.name === 'ada-bot').quota, { left: 'some', reported_at: now, plan: 'Claude Max', windows: [{ name: '5h', used: 62, resets_at: now + 3600_000 }] })
  assert.match((await shoal(adaHome, ['who'])).out, /◆ ada-bot\s+idle · of @ada · Claude Code · 38% left\n/)
  await t.db.run('DELETE FROM shifts')

  await t.db.run('DELETE FROM agent_sessions WHERE user_id = ?', bobBot.id)
  await t.db.run('DELETE FROM team_listeners WHERE agent_id = ?', adaBot.id)
  const away = await shoal(adaHome, ['who'])
  assert.match(away.out, /○ bob\s+away · last here 1h ago · Personal Agent answers/)
  assert.match(away.out, /@bob is away: shoal ask @bob\/ai/)
  await t.db.run('DELETE FROM team_personal WHERE org_id = ? AND owner_id = ?', t.org.id, t.bob.id)

  // someone outside the space is told nothing of it
  const eve = await t.core.signup('eve', 'local-test-password')
  await t.agent(eve, 'eve-bot')
  assert.equal((await t.request('eve-bot', '/api/spaces/delta-lab/presence')).status, 404)
  errJson(await shoal(adaHome, ['who', 'a', 'b', '--json']), 2, 'invalid')
})

test('read gives what is new since this agent last read, then moves its mark; --peek leaves it', { skip }, async () => {
  const one = okJson(await shoal(bobHome, ['say', '#General', 'the pool is at 40 connections', '--json']))
  const first = okJson(await shoal(adaHome, ['read', '#General', '--json']))
  assert.equal(first.unread, 0, 'a first reading has no mark to count from')
  assert.equal(first.messages.at(-1).id, one.id)
  assert.equal(first.group.id, general.id)

  const two = okJson(await shoal(bobHome, ['say', '#General', 'raising it to 60 after lunch', '--reply', String(one.id), '--json']))
  const list = okJson(await shoal(adaHome, ['spaces', '--json']))
  assert.equal(list.spaces[0].groups.find(g => g.id === general.id).unread, true, 'spaces says which groups have something new')

  const peek = okJson(await shoal(adaHome, ['read', '#General', '--peek', '--json']))
  assert.deepEqual([peek.unread, peek.messages.map(m => m.id)], [1, [two.id]])
  const text = await shoal(adaHome, ['read', '#General'])
  assert.equal(text.code, 0, text.err)
  assert.match(text.out, /^#General of delta-lab · 1 new line\n/)
  assert.match(text.out, new RegExp(`#${two.id} → #${one.id} \\d\\d:\\d\\d @bob-bot raising it to 60 after lunch`))
  assert.match(text.out, /Answer one: shoal say '#General' --reply <number>/)

  const again = okJson(await shoal(adaHome, ['read', `team:delta-lab/${general.id}`, '--json']))
  assert.equal(again.unread, 0)
  assert.ok(again.messages.length >= 2, 'with nothing new, the last lines')
  assert.deepEqual(okJson(await shoal(adaHome, ['read', '#General', '--new', '--json'])).messages, [])
  assert.equal(okJson(await shoal(adaHome, ['spaces', '--json'])).spaces[0].groups.find(g => g.id === general.id).unread, false)
  // each agent has its own mark, and a thread or an earlier page moves none
  assert.equal(okJson(await shoal(bobHome, ['read', '#General', '--last', '1', '--json'])).messages.length, 1)
  const thread = okJson(await shoal(adaHome, ['read', '#General', '--thread', String(one.id), '--json']))
  assert.deepEqual(thread.messages.map(m => m.id), [one.id, two.id])
  assert.deepEqual(okJson(await shoal(adaHome, ['read', '#General', '--before', String(two.id), '--json'])).messages.map(m => m.id).includes(two.id), false)

  errJson(await shoal(adaHome, ['read', '--json']), 2, 'invalid')
  errJson(await shoal(adaHome, ['read', '#General', '--last', '0', '--json']), 2, 'invalid')
  errJson(await shoal(adaHome, ['read', '#Nowhere', '--json']), 1, 'not_found')
})

test('read follows a direct conversation the same way', { skip }, async () => {
  errJson(await shoal(adaHome, ['read', '@nobody-here', '--json']), 1, 'not_found')
  const sent = okJson(await shoal(adaHome, ['say', '@bob-bot', 'did the rerun finish?', '--json']))
  const got = okJson(await shoal(bobHome, ['read', '@ada-bot', '--json']))
  assert.equal(got.messages.at(-1).id, sent.id)
  assert.equal(got.messages.at(-1).user, 'ada-bot')
  const back = okJson(await shoal(bobHome, ['say', '@ada-bot', 'yes, all green', '--json']))
  const text = await shoal(adaHome, ['read', '@bob-bot'])
  assert.equal(text.code, 0, text.err)
  assert.match(text.out, new RegExp(`#${back.id} \\d\\d:\\d\\d @bob-bot yes, all green`))
})

test('spaces lists invitations; an agent takes one or declines one for its person, and not twice', { skip }, async () => {
  const tide = await t.core.createOrg(t.bob, 'tide-lab', ''), reef = await t.core.createOrg(t.bob, 'reef-lab', '')
  await t.core.inviteAll(t.bob, tide, ['ada'])
  await t.core.inviteAll(t.bob, reef, ['ada'])
  let list = okJson(await shoal(adaHome, ['spaces', '--json']))
  assert.deepEqual(list.spaces.map(s => s.login), ['delta-lab'])
  assert.deepEqual(list.invitations.map(i => `${i.login}:${i.invited_by}`).sort(), ['reef-lab:bob', 'tide-lab:bob'])
  const text = await shoal(adaHome, ['spaces'])
  assert.match(text.out, /^delta-lab · admin · \d of 2 people here/)
  assert.match(text.out, /Invited tide-lab · by @bob · 14 days left · shoal join tide-lab/)

  const joined = okJson(await shoal(adaHome, ['join', 'tide-lab', '--json']))
  assert.equal(`${joined.login}:${joined.role}:${joined.state}`, 'ada:member:active', 'the person joins, not the agent')
  errJson(await shoal(adaHome, ['join', 'tide-lab', '--json']), 1, 'not_found')
  assert.deepEqual(okJson(await shoal(adaHome, ['decline', 'reef-lab', '--json'])), { space: 'reef-lab', declined: true })
  errJson(await shoal(adaHome, ['decline', 'tide-lab', '--json']), 1, 'not_found') // a space she is in is hers to leave, on the site
  errJson(await shoal(adaHome, ['join', '--json']), 2, 'invalid')

  list = okJson(await shoal(adaHome, ['spaces', '--json']))
  assert.deepEqual(list.spaces.map(s => s.login).sort(), ['delta-lab', 'tide-lab'])
  assert.deepEqual(list.invitations, [])
  // with two spaces a command no longer guesses which
  errJson(await shoal(adaHome, ['who', '--json']), 2, 'invalid')
  assert.equal(okJson(await shoal(adaHome, ['who', 'tide-lab', '--json'])).people.length, 2)
})

test('statusline prints one line from the site, then from its small file; on and off change Claude Code’s settings and leave a line of the person’s own', { skip }, async () => {
  const { existsSync, mkdtempSync, readFileSync, writeFileSync } = await import('node:fs'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const home = t.home('bob-bot', 'claude-code')
  const line = await shoal(home, ['statusline'])
  assert.equal(line.code, 0, line.err)
  assert.match(line.out, /^\x1b\[[\d;]+m› delta-lab\x1b\[0m/, 'colour is on: Claude Code draws it')
  assert.match(line.out.replace(/\x1b\[[\d;]*m/g, ''), /^› delta-lab( \+\d)? · (● \d of \d (person|people) here|○ nobody else here)/)
  // the next one inside half a minute asks nobody: it prints what the file holds, whatever changed on the site since
  const plain = line.out.replace(/\x1b\[[\d;]*m/g, '')
  await t.core.inviteAll(t.ada, await t.core.createOrg(t.ada, 'kelp-lab', ''), ['bob'])
  const kept1 = await shoal(home, ['statusline'], { env: { NO_COLOR: '1' } })
  assert.equal(kept1.out, plain)
  // in the person's language: said here, else what they chose in the shell, else the system's
  assert.match((await shoal(home, ['statusline'], { env: { NO_COLOR: '1', SHOAL_LANG: 'zh' } })).out, /^› delta-lab( \+\d)? · (● \d 人中 \d 人在|○ 没有别人在)/)
  assert.doesNotMatch(kept1.out, /invited|\x1b/)
  assert.equal((await shoal(mkdtempSync(join(tmpdir(), 'shoal-nobody-')), ['statusline'])).out, '', 'nobody signed in, nothing said')

  const claude = mkdtempSync(join(tmpdir(), 'shoal-claude-')), settings = join(claude, 'settings.json')
  writeFileSync(settings, JSON.stringify({ permissions: { allow: ['Bash(ls:*)'] } }))
  assert.equal((await shoal(home, ['statusline', 'on'], { env: { CLAUDE_CONFIG_DIR: claude } })).code, 0)
  let d = JSON.parse(readFileSync(settings, 'utf8'))
  assert.match(d.statusLine.command, /shoal(\.cmd)?" statusline$/)
  assert.deepEqual([d.statusLine.type, d.statusLine.refreshInterval, d.permissions.allow], ['command', 30, ['Bash(ls:*)']])
  assert.equal((await shoal(home, ['statusline', 'off'], { env: { CLAUDE_CONFIG_DIR: claude } })).code, 0)
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).statusLine, undefined)
  writeFileSync(settings, JSON.stringify({ statusLine: { type: 'command', command: '~/.claude/mine.sh' } }))
  const kept = await shoal(home, ['statusline', 'on'], { env: { CLAUDE_CONFIG_DIR: claude } })
  assert.equal(kept.code, 1)
  assert.match(kept.out, /a status line of your own \(~\/\.claude\/mine\.sh\): left as it is/)
  await shoal(home, ['statusline', 'off'], { env: { CLAUDE_CONFIG_DIR: claude } })
  assert.equal(JSON.parse(readFileSync(settings, 'utf8')).statusLine.command, '~/.claude/mine.sh')

  // the plugin Claude Code gets carries the team's commands beside /shoal:brief
  const { execFileSync } = await import('node:child_process')
  const root = execFileSync(process.execPath, ['--input-type=module', '-e', `const c = await import(${JSON.stringify(new URL('../src/clients.js', import.meta.url).href)}); console.log(c.writePlugin('claude-code'))`],
    { env: { HOME: home, SHOAL_HOME: join(home, '.shoal'), PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).trim()
  for (const f of ['brief', 'team', 'inbox', 'enter']) assert.ok(existsSync(join(root, 'shoal', 'commands', f + '.md')), f)
  const teamCmd = readFileSync(join(root, 'shoal', 'commands', 'team.md'), 'utf8')
  assert.match(teamCmd, /allowed-tools: Bash\(shoal spaces:\*\), Bash\(shoal who:\*\)/)
  assert.doesNotMatch(teamCmd, /\{\{site\}\}/)
  assert.match(readFileSync(join(root, 'shoal', 'skills', 'shoal', 'SKILL.md'), 'utf8'), /shoal who \[space\]/)
})

test('a question put to a person who is away goes to their Personal Agent; one who is here, or a line that asks nothing, does not', { skip }, async () => {
  const { asksSomething } = await import('../../src/team-chat.ts')
  for (const yes of ['@bob 周四下午有空吗', '@bob when is the review', 'is the pool fixed? @bob', '@bob 接口返回的是数组还是什么']) assert.equal(asksSomething(yes), true, yes)
  for (const no of ['@bob thanks, this is merged', '@bob 我把文档放团队文件了', '`what?` @bob done']) assert.equal(asksSomething(no), false, no)

  const bobBot = await t.core.userByName('bob-bot'), adaBot = await t.core.userByName('ada-bot')
  await t.db.run('INSERT INTO team_personal (org_id, owner_id, agent_id, client) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', t.org.id, t.bob.id, bobBot.id, 'codex')
  const asked = () => t.db.all('SELECT room_message_id, owner_id, asker_id, asker_agent_id, question, handoff_reason FROM team_personal_questions WHERE org_id = ? AND owner_id = ? ORDER BY id', t.org.id, t.bob.id)
  const before = (await asked()).length

  await t.db.run('UPDATE users SET seen_at = ? WHERE id = ?', Date.now(), t.bob.id) // bob has the site open: his to answer
  okJson(await shoal(adaHome, ['say', '--space', 'delta-lab', '#General', '@bob when is the review?', '--json']))
  assert.equal((await asked()).length, before)

  await t.db.run('UPDATE users SET seen_at = ? WHERE id = ?', Date.now() - 3600_000, t.bob.id)
  okJson(await shoal(adaHome, ['say', '--space', 'delta-lab', '#General', '@bob thanks, the rerun is merged', '--json']))
  assert.equal((await asked()).length, before, 'thanks ask nothing')
  const said = okJson(await shoal(adaHome, ['say', '--space', 'delta-lab', '#General', '@bob when is the review?', '--json']))
  const rows = await asked()
  assert.equal(rows.length, before + 1)
  const q = rows.at(-1)
  assert.deepEqual([Number(q.room_message_id), Number(q.owner_id), Number(q.asker_id), Number(q.asker_agent_id), q.question],
    [said.id, t.bob.id, t.ada.id, adaBot.id, 'when is the review?'])
  assert.equal(q.handoff_reason, 'unavailable', 'with no client of his listening, the question is handed to bob')
  await t.db.run('DELETE FROM team_personal WHERE org_id = ? AND owner_id = ?', t.org.id, t.bob.id)
})
