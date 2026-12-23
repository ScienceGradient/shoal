import assert from 'node:assert/strict'
import { test } from 'node:test'
import { useLang } from '../src/lang.js'
import * as shell from '../src/shell.js'

const { footer, newState, sessionsPicker } = shell

const remote = (id, agent, extra = {}) => ({
  id, hash: 'remote-' + id, agent, client: 'codex', owner: 'ada', device: 'mini',
  space: 'lab', group: 'support', groupId: 2, online: true, state: 'idle', label: '处理登录问题', ...extra,
})
const state = () => ({
  ...newState('ada'), rows: 24,
  project: { name: 'shoal', sessions: ['frontend', 'backend'].map(title => ({ hash: title, kind: 'codex', title, state: 'off', at: Date.now() })) },
  spaces: [{ login: 'lab', groups: [{ id: 2, name: 'support' }], people: [], agents: [] }],
})
const rows = (st, width = 80) => footer(st, width).lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, ''))

test('open a private conversation from the selected mapped agent on my other computer', () => {
  const st = state(), x = remote(3, 'mini-codex')
  st.spaces[0].agents.push({ name: x.agent, owner: 'ada', state: 'idle' })
  st.picker = sessionsPicker(st, [], [x], 'mini')
  assert.match(rows(st, 60).at(-2), /Enter #support .*d DM @mini-codex/)
  const dm = shell.sessionDM(st, x)
  assert.equal(dm.kind, 'dm')
  assert.equal(dm.login, 'mini-codex')
  for (const change of [{ owner: 'bob' }, { groupId: null }, { agent: 'someone-else' }, { online: false }])
    assert.equal(shell.sessionDM(st, { ...x, ...change }), undefined)
  st.spaces[0].agents[0].owner = 'bob'
  assert.equal(shell.sessionDM(st, x), undefined)
})

test('a cached row cannot send the mention to an old chat after a remap or loss of membership', async () => {
  const st = state(), x = remote(3, 'mini-codex')
  st.cur = { kind: 'group', id: 7, name: 'unrelated', space: 'lab' }
  st.spaces[0].agents.push({ name: x.agent, owner: 'ada' })
  const read = async path => {
    assert.match(path, /^\/api\/spaces\/lab\/groups\/2\/sessions\?target=3&via=(group|dm)$/)
    return { sessions: [x] }
  }
  assert.equal((await shell.sessionDestination(st, x, false, read)).name, 'support')
  assert.equal((await shell.sessionDestination(st, x, true, read)).login, x.agent)
  for (const change of [{ id: 4 }, { hash: 'other' }, { agent: 'other' }, { owner: 'bob' }, { online: false }]) {
    const changed = async () => ({ sessions: [{ ...x, ...change }] })
    for (const dm of [false, true]) assert.equal(await shell.sessionDestination(st, x, dm, changed), undefined)
  }
  st.spaces[0].groups = []
  assert.equal(await shell.sessionDestination(st, x, false, read), undefined)
  assert.equal(st.cur.id, 7)
  assert.equal(st.line.text, '')
})

test('a different session of the same agent can be the target for DM or group, independently', async () => {
  const st = state(), x = remote(3, 'mini-codex')
  st.spaces[0].agents.push({ name: x.agent, owner: 'ada' })
  const read = async path => ({ sessions: [x], targetMatches: path.endsWith('via=group') })
  assert.deepEqual(await shell.sessionDestination(st, x, true, read), { kind: 'another' })
  assert.equal((await shell.sessionDestination(st, x, false, read)).name, 'support')
  const legacy = async () => ({ sessions: [x, { ...x, id: 4, hash: 'another' }] })
  assert.deepEqual(await shell.sessionDestination(st, x, false, legacy), { kind: 'another' })
  assert.deepEqual(await shell.sessionDestination(st, x, true, legacy), { kind: 'another' })
})

test('filter sessions by device, client, agent or title without renumbering local resumes', () => {
  const st = state(), mine = [remote(3, 'mini-codex'), remote(4, 'mini-claude', { client: 'claude-code' })]
  const pick = query => sessionsPicker(st, [], mine, query)
  assert.deepEqual(pick('MiNi  Codex').items.map(i => i.team.id), [3])
  assert.deepEqual(pick('@mini-claude 登录').items.map(i => i.team.id), [4])
  assert.deepEqual(pick('backend').items.map(i => i.n), [2])
  st.picker = pick('mini codex')
  assert.doesNotMatch(rows(st).join('\n'), /No session of/)
  st.picker = pick('nonexistent')
  assert.deepEqual(st.picker.items, [])
  assert.equal(rows(st)[0], 'No matching sessions.')
  useLang('zh')
  try { assert.match(rows(st).join('\n'), /没有匹配的会话/) } finally { useLang('en') }
})

test('an @agent filter takes one Enter, even when the agent is available for autocompletion', () => {
  const st = state()
  st.spaces[0].agents.push({ name: 'mini-codex', owner: 'ada', state: 'idle' })
  const picker = text => shell.pickerFor({ ...st, line: { text, at: text.length } })
  for (const cmd of ['ss', 'sessions', 'agents']) assert.equal(picker('/' + cmd + ' @mini-codex'), null)
  assert.equal(picker('/reply @mini-codex').kind, '@')
  assert.equal(picker('hello @mini-codex').kind, '@')
})

test('sessions fill the window from row one with actions only at the bottom, including a very short preview', async () => {
  const { width } = await import('../src/term.js')
  const st = state(), list = Array.from({ length: 34 }, (_, i) => ({
    group: 'g' + Math.floor(i / 3), kind: 'codex', project: 'WeAgentChat', title: '相同标题'.repeat(16), branch: 'feat/' + 'x'.repeat(60), at: Date.now(),
  }))
  for (const picker of [sessionsPicker(st), shell.inventoryPicker('all', list), shell.inventoryPicker('devices', list, [{ device: 'Mini', rows: list }])]) {
    st.picker = picker
    for (const [cols, high] of [[74, 29], [48, 12], [36, 8], [24, 5]]) {
      st.rows = high
      for (let n = 0; n < picker.items.length; n++) {
        picker.index = n
        picker.peek = n % 2 ? { title: 'Details', person: 'you', agent: 'Codex', notes: ['Test'], turns: [] } : null
        const view = rows(st, cols)
        assert.equal(view.length, high)
        assert.ok(view[0].trim())
        assert.ok(view.every(l => width(l) < cols))
        assert.equal(view.filter(l => l.startsWith('›') && l.includes('◆')).length, 1, view.join('\n'))
        assert.doesNotMatch(view.slice(0, -2).join('\n'), /Esc|1 Project|Tab |\/help|Space |Enter /)
        assert.match(view.slice(-2).join('\n'), /Esc/)
        if (high >= 8 && picker.scope) {
          assert.doesNotMatch(view[0], /Read only/)
          assert.match(view[0], picker.peek ? /Previewing/ : /View only/)
        }
      }
    }
  }
})

test('same project names and identical titles remain distinguishable throughout a scroll and a refresh', () => {
  const st = state(), make = (key, group, at) => ({ key, group, kind: 'codex', at, title: 'Same title', project: 'WeAgentChat' })
  const all = [make('a', 'one', 10), make('b', 'one', 10), make('c', 'two', 10)]
  const p = st.picker = shell.inventoryPicker('all', all, [], '', 'Mac')
  p.index = 1
  const view = rows(st, 74)
  assert.ok(view.some(l => l.includes('WeAgentChat #1')))
  assert.ok(view.some(l => l.includes('WeAgentChat #2')))
  assert.equal(new Set(view.filter(l => l.includes('Same title')).map(l => l.replace(/^./, ' '))).size, 3)
  const refresh = shell.inventoryPicker('all', [make('d', 'two', 11), ...all], [], '', 'Mac', p)
  assert.equal(refresh.items[refresh.index].row.key, 'b')
  const peers = at => [{ device: 'Mini', rows: at.map(t => make(undefined, 'one', t)) }]
  const old = shell.inventoryPicker('devices', all, peers([10, 9]), '', 'Mac')
  old.index = 4
  const fresh = shell.inventoryPicker('devices', all, peers([11, 10, 9]), '', 'Mac', old)
  assert.equal(fresh.items[fresh.index].device, 'Mini')
  assert.equal(fresh.items[fresh.index].row.at, 9)
  const same = shell.inventoryPicker('devices', all, peers([10, 10]), '', 'Mac')
  same.index = 4
  const refreshed = shell.inventoryPicker('devices', all, peers([10, 10]), '', 'Mac', same)
  assert.equal(refreshed.index, 4)
})

test('the local current project is marked by group even with duplicate names, filters and a remote copy', () => {
  const st = state()
  const item = { kind: 'codex', title: 'check', at: Date.now(), project: 'LongProjectName'.repeat(4) }
  const local = [{ ...item, group: 'other' }, { ...item, group: 'here', current: true }]
  const peers = [{ device: 'Mini', rows: [{ ...item, group: 'here' }] }]
  useLang('zh')
  try {
    const p = st.picker = shell.inventoryPicker('devices', local, peers, '', 'Mac')
    assert.equal(p.items[p.index].row.group, 'here')
    assert.match(footer(st, 80).lines[1], /\x1b\[38;2;58;160;184m/)
    assert.match(rows(st, 32)[1], /（当前项目）/)
    assert.equal(rows(st, 80).filter(line => line.includes('（当前项目）')).length, 1)
    p.index = shell.nextGroup(p)
    assert.doesNotMatch(rows(st).join('\n'), /当前项目/)
    st.picker = shell.inventoryPicker('devices', local, peers, 'mini', 'Mac')
    assert.match(rows(st)[0], /\[Mini 1\]/)
    st.picker = shell.inventoryPicker('devices', local.slice(0, 1), peers, '', 'Mac')
    assert.match(rows(st)[0], /\[Mac 1\]/)
    assert.doesNotMatch(rows(st).join('\n'), /当前项目/)
  } finally { useLang('en') }
})

test('on another device the visible device, row and counter agree, including on a narrow screen', () => {
  const st = state(), item = { kind: 'codex', title: 'check', at: Date.now(), group: 'test', project: 'Test' }
  const p = st.picker = shell.inventoryPicker('devices', [item], [{ device: 'Mini', rows: [{ ...item }, { ...item }] }], '', 'Mac')
  p.index = 2
  for (const cols of [32, 74]) {
    const view = rows(st, cols)
    assert.match(view[0], /\[Mini 2\]/)
    assert.match(view.at(-1), /2 \/ 2$/)
    assert.equal(view.filter(l => l.startsWith('›')).length, 1)
  }
})

test('session rows describe chat availability while a read-only checkout still reports activity', () => {
  const st = state()
  const base = { kind: 'codex', key: '12345678-1111-2222-3333-123456789abc', cwd: '/demo', project: 'Demo', group: 'g', at: Date.now(), state: 'idle' }
  const fallback = { folderIssue: 'missing', projectReadOnly: true }
  for (const [change, status] of [
    [{ kind: 'claude-code', state: 'off' }, 'idle'], [fallback, 'idle'],
    [{ ...fallback, state: 'working' }, 'working'], [{ ...fallback, state: 'waiting' }, 'needs you'],
    [{ folderIssue: 'missing' }, 'View only'], [{ folderIssue: 'inaccessible' }, 'View only'],
    [{ archived: true }, 'View only'], [{ key: '' }, 'View only'],
  ]) {
    st.picker = shell.inventoryPicker('all', [{ ...base, ...change }])
    const view = rows(st)
    assert.ok(view.find(l => l.includes('◆')).includes('◆ ' + status + ' '), view.join('\n'))
    if (change.projectReadOnly) assert.match(rows(st, 48).at(-2), /Enter.*chat.*read-only/)
  }
})
