import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, unlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshot, receive } from '../src/inventory.js'
import { inventoryPicker, newState, footer } from '../src/shell.js'
import * as shell from '../src/shell.js'
import { useLang } from '../src/lang.js'
import { sha256 } from '../src/sessions.js'
import { usageOf } from '../src/cli.js'
import { teamSite, skip } from './team-site.js'

const row = { kind: 'codex', key: randomUUID(), title: 'same', group: 'a'.repeat(64), project: 'demo', state: 'idle', at: 1, cwd: process.cwd() }
const twin = { ...row, key: randomUUID() }
const peer = snapshot([row, twin], 'Mini')
const ref = peer.rows[1].ref
test('remote Codex targets are opaque, exact and stable after a refresh', t => {
  assert.match(ref, /^[a-f0-9]{64}$/)
  assert.notEqual(ref, peer.rows[0].ref)
  assert.ok(!JSON.stringify(peer).includes(twin.key) && !JSON.stringify(peer).includes(row.cwd))
  const dir = mkdtempSync(join(tmpdir(), 'shoal-refs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const saved = receive(peer, dir)
  assert.equal(saved.rows[1].ref, ref)
  const p = inventoryPicker('devices', [], [saved], '', 'Mac')
  p.index = 1
  const updated = snapshot([{ ...twin, title: 'changed', at: 10 }, row], 'Mini')
  assert.equal(inventoryPicker('devices', [], [updated], '', 'Mac', p).index, 0)
  const claude = snapshot([{ ...row, kind: 'claude-code' }]).rows[0]
  assert.match(claude.ref, /^[a-f0-9]{64}$/)
  assert.notEqual(claude.ref, peer.rows[0].ref)
  assert.ok(!JSON.stringify(claude).includes(row.key))
})

test('inventory sessions use Enter for chat, writing needs a separate confirmation that never follows the selection', () => {
  useLang('zh')
  const p = inventoryPicker('devices', [], [peer], '', 'Mac')
  const lines = () => footer({ ...newState('ada'), picker: p, rows: 18 }, 76).lines.join('\n')
  assert.match(lines(), /回车看对话.*空格预览.*W.*写/)
  assert.match(lines().split('\n')[0], /远端会话/)
  assert.doesNotMatch(lines().split('\n')[0], /只读/)
  const press = text => shell.inventoryAction(p, { name: 'text', text })
  assert.equal(shell.inventoryAction(p, { name: 'enter' }), 'read-only')
  assert.ok(!shell.inventoryAction(p, { name: 'text', text: 'w', pasted: true }))
  for (const flag of ['pasted', 'combined']) {
    assert.equal(press('w'), 'confirm')
    assert.ok(!shell.inventoryAction(p, { name: 'text', text: 'y', [flag]: true }))
    assert.ok(!press('y'))
  }
  assert.equal(press('w'), 'confirm')
  assert.match(lines(), /Y.*确认/)
  p.index++
  assert.ok(!press('y'))
  assert.equal(press('w'), 'confirm')
  assert.equal(press('y'), 'workspace-write')
  assert.equal(shell.inventoryAction(p, { name: 'enter' }), 'read-only')
  assert.equal(shell.inventoryAction(inventoryPicker('all', [row]), { name: 'enter' }), 'read-only')
  assert.ok(!shell.inventoryAction(inventoryPicker('devices', [], [snapshot([{ ...row, archived: true }])]), { name: 'enter' }))
})

test('all inventory tabs keep Enter available in preview, including remote Claude Code, with no resume from stale rows', () => {
  useLang('zh')
  for (const kind of ['codex', 'claude-code']) {
    const record = { ...row, kind }
    for (const p of [inventoryPicker('all', [record]), inventoryPicker('devices', [record]), inventoryPicker('devices', [], [snapshot([record])])]) {
      const lines = () => footer({ ...newState('ada'), picker: p, rows: 14 }, 72).lines
      assert.match(lines()[0], p.items[0].info.local ? /本机会话/ : /远端会话/)
      p.peek = { title: 'Example', notes: [], turns: [] }
      assert.match(lines()[0], /预览中/)
      assert.match(lines().at(-2), p.items[0].info.local ? /回车进入对话.*空格收起/ : /回车看对话.*空格收起/)
      assert.equal(shell.inventoryAction(p, { name: 'enter' }), 'read-only')
      assert.equal(shell.inventoryAction(p, { name: 'text', text: 'w' }), 'confirm')
      assert.match(lines()[0], /确认写入/)
      assert.equal(shell.inventoryAction(p, { name: 'text', text: 'y' }), 'workspace-write')
    }
  }
  for (const p of [inventoryPicker('all', [{ ...row, archived: true }]), inventoryPicker('devices', [], [{ device: 'Mini', rows: [row] }])]) {
    const lines = footer({ ...newState('ada'), picker: p, rows: 14 }, 72).lines
    assert.match(lines[0], /仅查看/)
    assert.doesNotMatch(lines.at(-2), /回车|W /)
    assert.ok(!shell.inventoryAction(p, { name: 'enter' }))
  }
})

test('full access is an explicit default for this Shoal profile and can be undone', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shoal-access-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
  const access = (profile, ...args) => spawnSync(process.execPath, [cli, 'sessions', '--access', ...args], {
    env: { ...process.env, HOME: dir, SHOAL_HOME: join(dir, profile) }, encoding: 'utf8', timeout: 4000,
  })
  assert.equal(access('mine').stdout.trim(), 'read-only')
  assert.equal(access('mine', 'full').status, 0)
  assert.equal(access('mine').stdout.trim(), 'full')
  assert.equal(access('other').stdout.trim(), 'read-only')
  assert.notEqual(access('mine', 'bad').status, 0)
  assert.equal(access('mine', 'read-only').status, 0)
  assert.equal(access('mine').stdout.trim(), 'read-only')
})

test('Full Access is visible before Enter, V opens read-only once, and preview never launches a client', () => {
  useLang('zh')
  for (const p of [inventoryPicker('all', [row]), inventoryPicker('devices', [], [peer])]) {
    const st = { ...newState('me'), picker: p, rows: 16, sessionAccess: 'full' }
    const action = key => shell.inventoryAction(p, key, st.sessionAccess)
    assert.match(footer(st, 80).lines[0], /Full Access/)
    const hint = () => footer(st, 80).lines.at(-2)
    assert.match(hint(), /回车.*Full Access.*空格预览.*V 只读/)
    assert.ok(!action({ name: 'text', text: ' ' }))
    p.peek = { title: 'same', notes: [], turns: [] }
    assert.equal(action({ name: 'enter' }), 'full')
    assert.equal(action({ name: 'text', text: 'v' }), 'read-only')
    assert.equal(action({ name: 'enter' }), 'full')
    assert.ok(!action({ name: 'enter', pasted: true }))
    assert.ok(!action({ name: 'text', text: 'w' }))
  }
  const local = { ...newState('me'), sessionAccess: 'full', rows: 16, project: { name: 'demo', sessions: [row] } }
  local.picker = shell.sessionsPicker(local, [])
  assert.match(footer(local, 80).lines.at(-2), /回车.*Full Access.*空格预览.*V 只读/)
  assert.ok(!shell.inventoryAction(inventoryPicker('all', [{ ...row, archived: true }]), { name: 'enter' }, 'full'))
})

test('only a full-access host may launch an unsandboxed Codex or Claude session, always by exact reference', async () => {
  const { nativeCommand } = await import('../src/remote.js')
  for (const kind of ['codex', 'claude-code']) {
    const s = { ...twin, kind }, target = snapshot([s], 'Mac').rows[0].ref
    const request = { mode: 'full', ref: target, allowFull: true, cwd: '/tmp' }
    for (const grant of [false, true]) assert.throws(() => nativeCommand([s], request, grant), { status: 21 })
    const plan = nativeCommand([s], request, 'full', () => false)
    assert.equal(plan.cwd, s.cwd)
    assert.deepEqual(plan.args, kind === 'codex'
      ? ['resume', '--sandbox', 'danger-full-access', '--ask-for-approval', 'never', '-C', s.cwd, s.key]
      : ['--resume', s.key, '--permission-mode', 'bypassPermissions'])
    if (kind === 'codex') {
      const owned = nativeCommand([s], request, 'full', () => true)
      assert.deepEqual(owned.args.slice(-3), ['chat', 'codex', s.key])
    } else assert.throws(() => nativeCommand([s], request, 'full', () => true), { status: 25 })
    assert.throws(() => nativeCommand([{ ...s, archived: true }], request, 'full'), { status: 27 })
    assert.throws(() => nativeCommand([s], { ...request, mode: 'other' }, 'full'), { status: 21 })
    const read = nativeCommand([s], { ref: target }, 'full', () => false)
    assert.ok(read.args.includes(kind === 'codex' ? 'read-only' : 'plan'))
  }
})

test('Claude resumes the selected ID with read tools by default and still needs explicit write consent', async () => {
  const { nativeCommand } = await import('../src/remote.js')
  const record = { ...twin, kind: 'claude-code' }
  const req = { ref: snapshot([record]).rows[0].ref }
  const plan = nativeCommand([record, twin], req, false)
  assert.equal(plan.bin, 'claude')
  assert.deepEqual(plan.args, ['--resume', twin.key, '--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--strict-mcp-config'])
  assert.throws(() => nativeCommand([record], { ...req, mode: 'workspace-write' }, false))
  assert.deepEqual(nativeCommand([record], { ...req, mode: 'workspace-write' }, true).args, ['--resume', twin.key, '--permission-mode', 'manual'])
  assert.throws(() => nativeCommand([record], { ref }, true))
})

test('the host resolves only its local live record, denies stale, ambiguous, busy or elevated resumes', async () => {
  const { nativeCommand } = await import('../src/remote.js')
  const req = { ref, cwd: '/tmp/evil', argv: ['--dangerously-bypass-approvals-and-sandbox'], key: row.key }
  const plan = nativeCommand([row, twin], req, false)
  assert.equal(plan.cwd, twin.cwd)
  assert.deepEqual(plan.args, ['resume', '--no-daemon', '--sandbox', 'read-only', '--ask-for-approval', 'never', '-C', twin.cwd, twin.key])
  for (const list of [[], [row], [twin, twin], [{ ...twin, archived: true }], [{ ...twin, cwd: '' }], [{ ...twin, kind: 'claude-code' }]])
    assert.throws(() => nativeCommand(list, req, true))
  const locked = nativeCommand([twin], req, false, () => true)
  assert.equal(locked.bin, process.execPath)
  assert.deepEqual(locked.args.slice(-3), ['view', 'codex', twin.key])
  assert.throws(() => nativeCommand([twin], { ref, mode: 'all' }, true))
  const edit = { ref, mode: 'workspace-write' }
  assert.throws(() => nativeCommand([twin], edit, false))
  assert.ok(nativeCommand([twin], edit, true).args.includes('workspace-write'))
})

test('missing worktrees, held Codex locks, inaccessible folders, archived and stale targets are distinct', async t => {
  const { nativeCommand } = await import('../src/remote.js')
  const dir = mkdtempSync(join(tmpdir(), 'shoal-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const missing = { ...twin, cwd: join(dir, 'gone') }
  const request = { ref }
  for (const mode of ['read-only', 'workspace-write']) {
    const open = (list, held = false) => nativeCommand(list, { ...request, mode }, true, () => held)
    assert.throws(() => open([missing]), { status: 26 })
    if (mode === 'read-only') assert.deepEqual(open([twin], true).args.slice(-3), ['view', 'codex', twin.key])
    else assert.throws(() => open([twin], true), { status: 25 })
    assert.throws(() => open([{ ...twin, cwd: '' }]), { status: 28 })
    assert.throws(() => open([{ ...twin, archived: true }]), { status: 27 })
    assert.throws(() => open([]), { status: 20 })
    assert.throws(() => open([twin, twin]), { status: 20 })
  }
  mkdirSync(missing.cwd)
  assert.equal(nativeCommand([missing], request, false).cwd, missing.cwd)
})

test('only preflight failure permits fallback, never a refusal or a disconnect after opening', async () => {
  const { chooseTransport } = await import('../src/remote.js')
  const fail = async () => { throw new Error('unavailable') }
  let attempts = 0
  const relay = async () => { attempts++; return 'server' }
  assert.equal(await chooseTransport([fail], relay), 'server')
  assert.equal(await chooseTransport([async () => 'ssh'], relay), 'ssh')
  await assert.rejects(async () => { await chooseTransport([async () => 'ssh'], relay); throw new Error('busy') }, /busy/)
  assert.equal(attempts, 1)
  // one that takes its time does not hold up the way through the site, and is let go when it comes after all
  let closed = false
  const slow = () => new Promise(r => setTimeout(() => r({ wire: { send: async () => {}, close: () => { closed = true } } }), 60))
  assert.equal(await chooseTransport([slow, fail], relay, 20), 'server')
  await new Promise(r => setTimeout(r, 80))
  assert.ok(closed)
  await assert.rejects(chooseTransport([fail], fail), /unavailable/)
})

test('what passes through the site is sealed for one connection, and refuses replay, wrong direction and tampering', async () => {
  const { agree, cipher, keyPair } = await import('../src/relay.js')
  const host = keyPair(), caller = keyPair(), id = randomBytes(32).toString('hex'), channel = randomBytes(32).toString('hex')
  const key = agree(host.secret, caller.pub, id, [host.pub, caller.pub])
  assert.equal(agree(caller.secret, host.pub, id, [host.pub, caller.pub]), key)
  assert.notEqual(agree(caller.secret, host.pub, randomBytes(32).toString('hex'), [host.pub, caller.pub]), key)
  assert.notEqual(agree(keyPair().secret, host.pub, id, [host.pub, caller.pub]), key)
  const sender = cipher(key, channel), reader = cipher(key, channel)
  const packet = sender.seal({ data: 'SECRET MESSAGE' })
  assert.ok(!packet.includes('SECRET'))
  assert.throws(() => cipher(key, 'other').open(packet))
  assert.throws(() => cipher('0'.repeat(64), channel).open(packet))
  assert.throws(() => reader.open((packet.startsWith('A') ? 'B' : 'A') + packet.slice(1)))
  assert.deepEqual(reader.open(packet), { data: 'SECRET MESSAGE' })
  assert.throws(() => reader.open(packet))
})

test('a wire says again what the network lost, sends together what waited, and stops at a refusal', async () => {
  const { connection, keyPair, agree } = await import('../src/relay.js')
  const a = keyPair(), b = keyPair(), id = '1'.repeat(64), key = agree(a.secret, b.pub, id, [a.pub, b.pub])
  const boxes = new Map(), posts = []
  let trouble = 2
  const post = async body => {
    if (body.frames) posts.push(body.frames.length)
    if (body.frames && trouble-- > 0) throw Object.assign(new Error('lost'), { status: 502 })
    const box = boxes.get(body.address) ?? []
    boxes.set(body.address, box)
    if (body.frames) { for (const f of body.frames) if (!box.some(x => x.n === f.n)) box.push(f); return {} }
    await new Promise(r => setTimeout(r, 5))
    return { frames: box.filter(f => f.n > body.after) }
  }
  const client = connection(key, false, post), host = connection(key, true, post)
  await Promise.all(['a', 'b', 'c'].map(x => client.send({ x })))
  assert.deepEqual([(await host.read()).x, (await host.read()).x, (await host.read()).x], ['a', 'b', 'c'])
  assert.deepEqual(posts, [1, 1, 1, 2], 'the first alone, again until it is there; what came meanwhile in one')
  const refused = connection(key, false, async () => { throw Object.assign(new Error('no'), { status: 403 }) })
  await assert.rejects(refused.send({}), /no/)
  client.close()
  await assert.rejects(client.send({}))
})

test('device help explains who may come in and that SSH of one\'s own is read-only unless said', () => {
  assert.match(usageOf('devices'), /allow lets.*read-only unless/s)
  assert.match(usageOf('sessions'), /Tab.*Enter.*W/)
})

test('a transcript only resolves the exact Codex ref, even with a missing working folder or an active writer', async () => {
  const { nativeCommand } = await import('../src/remote.js')
  const plan = nativeCommand([{ ...twin, archived: true, cwd: '' }], { mode: 'preview', ref }, false, () => true)
  assert.deepEqual(plan.args.slice(-3), ['preview', 'codex', twin.key])
  assert.throws(() => nativeCommand([], { mode: 'preview', ref }, 'full'))
})

test('full history preserves multiline long replies and hides tools and secrets', async () => {
  const { visibleMessage } = await import('../src/session-dialog.js')
  const body = 'first\n' + 'x'.repeat(8500) + ' last'
  const item = {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:body}]}}
  assert.deepEqual(visibleMessage(item), { role:'assistant', text:body })
  assert.equal(visibleMessage({ type:'response_item',payload:{type:'function_call_output',output:'secret'} }), null)
  assert.equal(visibleMessage({...item,payload:{...item.payload,role:'developer'}}), null)
})

test('preview handoff waits for the reverse socket to reopen and only retries connection errors', async () => {
  const { reconnectAfterPreview } = await import('../src/remote.js')
  let attempts = 0
  const result = await reconnectAfterPreview(() => {
    if (++attempts < 3) throw Object.assign(new Error('reopening'), {code:'ECONNREFUSED'})
    return 'ready'
  }, async () => {})
  assert.equal(result, 'ready')
  await assert.rejects(reconnectAfterPreview(() => { throw new Error('denied') }, async () => {}), /denied/)
})

test('Full Access attaches only the matching live background Claude session', async () => {
  const { nativeCommand } = await import('../src/remote.js')
  const record = { ...twin, kind: 'claude-code' }
  const request = {ref:snapshot([record]).rows[0].ref, mode:'full'}
  const agents = () => [
    {kind:'background', sessionId:row.key, id:'wrong'},
    {kind:'background', sessionId:record.key, id:'bg-095'},
  ]
  assert.deepEqual(nativeCommand([record],request,'full',()=>false,agents).args,['attach','bg-095'])
  assert.throws(() => nativeCommand([record],request,false,()=>false,agents))
})

test('the active Codex turn is view-only until it completes, fails or is interrupted', async () => {
  const { runningAfter } = await import('../src/session-dialog.js')
  const event = type => ({type:'event_msg',payload:{type}})
  assert.equal(runningAfter(false,event('task_started')),true)
  assert.equal(runningAfter(true,event('agent_message')),true)
  for(const end of ['task_complete','turn_aborted','turn_failed']) assert.equal(runningAfter(true,event(end)),false)
})

test('owner chat distinguishes queue time from the turn and shows tool progress without exposing payloads', async () => {
  const { turnProgress, ownerPrompt } = await import('../src/session-dialog.js')
  useLang('en')
  const at = n => new Date(1000*n).toISOString()
  const event = (type, n) => ({ type:'event_msg', timestamp:at(n), payload:{type} })
  let turn = turnProgress(null, event('task_started', 10))
  assert.match(ownerPrompt(null, 9000, 12000), /queued.*3s/i)
  assert.match(ownerPrompt(turn, null, 12000), /working.*2s/i)
  turn = turnProgress(turn, {type:'response_item', timestamp:at(13), payload:{type:'custom_tool_call',name:'exec_command',input:'PRIVATE'}})
  assert.match(ownerPrompt(turn, null, 17000), /7s.*exec_command/i)
  assert.doesNotMatch(ownerPrompt(turn, null, 17000), /PRIVATE/)
  turn = turnProgress(turn, {type:'response_item',timestamp:at(20),payload:{type:'custom_tool_call_output',output:'PRIVATE'}})
  assert.match(ownerPrompt(turn,null,23000), /13s.*tool returned/i)
  assert.deepEqual(turnProgress(turn, event('token_count', 24)), turn)
  assert.equal(turnProgress(turn, event('task_complete',25)),null)
  assert.equal(ownerPrompt(null,null,26000),'› ')
})

test('a verified idle shared writer resumes the original Codex ID in the native terminal', async () => {
  const { nativeCommand } = await import('../src/remote.js')
  const req = {ref, mode:'full'}
  const plan = nativeCommand([twin],req,'full',()=>true,undefined,()=>true)
  assert.equal(plan.bin,'codex')
  assert.equal(plan.args[0],'resume')
  assert.equal(plan.args.at(-1),twin.key)
  assert.deepEqual(nativeCommand([twin],req,'full',()=>true,undefined,()=>false).args.slice(-3),['chat','codex',twin.key])
})

test('only a confirmed Shoal submission owns its original turn, even after reconnect', async () => {
  const { turnProgress, maySend, matchesSubmission } = await import('../src/session-dialog.js')
  const { sha256 } = await import('../src/sessions.js')
  const id = randomUUID(), at = '2026-12-22T07:00:00Z'
  const event = (type,extra) => ({type:'event_msg',timestamp:at,payload:{type,turn_id:id,...extra}})
  const start = turnProgress(null,event('task_started',{turn_attribution:{turn_trigger:'queue'}}))
  const turn = turnProgress(start,event('item_completed',{item:{type:'UserMessage',content:[{type:'text',text:'my message'}]}}))
  const sent = { hash:sha256('my message'), at:Date.parse(at) - 10 }
  assert.equal(matchesSubmission(turn,sent),true)
  assert.equal(matchesSubmission({...turn,source:'tui'},sent),false)
  assert.equal(matchesSubmission(turn,{...sent,hash:sha256('other')}),false)
  assert.equal(matchesSubmission(turn,{...sent,at:Date.parse(at)+1000}),false)
  assert.equal(maySend(turn,id),true)
  assert.equal(maySend(turn,randomUUID()),false)
  assert.equal(maySend(null,null),true)
  assert.deepEqual(turnProgress(turn,event('turn_aborted',{turn_id:randomUUID()})),turn)
})
