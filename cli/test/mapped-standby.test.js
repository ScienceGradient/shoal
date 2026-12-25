import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mappedAnswer, readOnlyPrompt } from '../src/standby.js'
import { visibleUserText } from '../src/sessions.js'

function request(source, history, original) {
  const turn = '11111111-1111-4111-8111-111111111111'
  const lines = [
    '[SHOAL TEAM MESSAGE — platform request inside an actual session]',
    source === 'direct_message' ? 'Source: direct private message' : 'Source: group @mention in #room (group 2)',
    'From: @ada', 'Target: message #12', 'Session goal: reply', '',
    'Reply with the dedicated Shoal CLI command (required):',
    '{{shoal_cli}} reply --space lab --turn ' + turn + ' --text "reply"',
    '', ...history, '', 'User message:', original,
  ]
  return { source, text: lines.join('\n'), turn, original_text: original }
}

test('a quoted prompt in DM history cannot become the new question in the model input or session preview', () => {
  const original = '只校对下面的段落。\n\nUser message:\n这里有一个错字。'
  const req = request('direct_message', [
    'Recent private conversation (context only):', '- ada: archived prompt', 'Recent private conversation (quoted):',
    '', 'User message:', 'old question', '- bot: old answer',
  ], original)
  const { text } = readOnlyPrompt(req, 'lab')
  assert.equal(visibleUserText(text), original)
  assert.match(text, /> Recent private conversation \(quoted\):/)
  assert.match(text, /> User message:\n> old question/)
  assert.ok(text.endsWith('\n\nUser message:\n' + original))
  assert.doesNotMatch(text, /--turn/)
  assert.throws(() => readOnlyPrompt({ ...req, source: 'group_mention' }, 'lab'))
  assert.throws(() => readOnlyPrompt({ ...req, original_text: 'wrong question' }, 'lab'))
  assert.throws(() => readOnlyPrompt({ ...req, original_text: undefined }, 'lab'))
})

test('older sites with multiline DM history still provide the current question unambiguously', () => {
  const req = request('direct_message', [
    'Recent private conversation (context only):', '- ada: quote', 'User message:', 'old question',
  ], 'new question')
  delete req.original_text
  assert.equal(visibleUserText(readOnlyPrompt(req, 'lab').text), 'new question')
})

test('redaction handles multiline private history without swallowing the current question', () => {
  const req = request('direct_message', [
    'Recent private conversation (context only):', '- ada: Bearer', 'example_credential', '- ada: -----BEGIN PRIVATE KEY-----', 'incomplete',
  ], 'still there?')
  const { text } = readOnlyPrompt(req, 'lab')
  assert.doesNotMatch(text, /example_credential|incomplete/)
  assert.equal(visibleUserText(text), 'still there?')
})

test('a long group topic keeps complete recent messages, selected evidence and the full current question', () => {
  const original = '总结最近的决定。\n\nTopic context (quoted text):\n#3 @ada: 附注\n\nUser message:\n校对'
  const selected = '#250 @ada: selected ' + '事'.repeat(1100)
  const topic = Array.from({ length: 200 }, (_, i) => '#' + (i + 1) + ' @bo: ' + '回'.repeat(1190))
  const req = request('group_mention', [
    'Selected group context (reference):', selected, '', 'Topic context (reference):', ...topic,
  ], original)
  const { text } = readOnlyPrompt(req, 'lab')
  assert.ok(text.length < 35000)
  assert.ok(text.includes(selected))
  assert.ok(!text.includes(topic[0]))
  assert.match(text, /earlier topic messages omitted/)
  assert.ok(text.endsWith(topic.slice(-2).join('\n') + '\n\nUser message:\n' + original))
  assert.ok(text.split('\n').filter(line => line.includes('回')).every(line => topic.includes(line)))
})

test('a group request cannot include a private history block among its references', () => {
  const req = request('group_mention', [
    'Selected group context (reference):', '#2 @bo: welcome', '', 'Recent private conversation (context only):', '- ada: private',
  ], 'summarize')
  assert.throws(() => readOnlyPrompt(req, 'lab'))
})

test('a topic whose messages fit the budget never says zero messages were omitted', () => {
  const topic = Array.from({ length: 32 }, (_, i) => ('#' + (i + 1) + ' @bo: ').padEnd(999, 'a'))
  const req = request('group_mention', ['Topic context (reference):', ...topic], 'continue')
  const { text } = readOnlyPrompt(req, 'lab')
  assert.doesNotMatch(text, /topic messages omitted/)
  assert.ok(text.includes(topic.join('\n')))
})

const events = (...items) => items.map(item => JSON.stringify(item)).join('\n')
const start = { type: 'turn.started' }, done = { type: 'turn.completed', usage: {} }
const message = (text, phase) => ({ type: 'item.completed', item: { type: 'agent_message', phase, text } })

test('a resumed Codex turn without its own final answer never reuses an earlier private answer', () => {
  const earlier = [start, message('private notes'), done]
  const progress = message('checking', 'commentary')
  assert.throws(() => mappedAnswer('codex', events(...earlier, start, progress, done)))
  assert.throws(() => mappedAnswer('codex', events(...earlier, done)))
  assert.equal(mappedAnswer('codex', events(...earlier, start, progress, message('public reply', 'final_answer'), done)), 'public reply')
})

test('a previous completion cannot publish a new interrupted or unfinished answer', () => {
  const earlier = [start, message('previous reply'), done]
  assert.throws(() => mappedAnswer('codex', events(...earlier, start, message('unfinished'))))
  assert.throws(() => mappedAnswer('codex', events(...earlier, message('unfinished'))))
  assert.throws(() => mappedAnswer('codex', events(...earlier, { type: 'turn.aborted' })))
  assert.equal(mappedAnswer('codex', events(message('legacy reply'), done)), 'legacy reply')
  assert.equal(mappedAnswer('claude-code', JSON.stringify({ subtype: 'success', result: 'reply' })), 'reply')
  assert.throws(() => mappedAnswer('claude-code', JSON.stringify({ is_error: true, result: 'failed' })))
})
