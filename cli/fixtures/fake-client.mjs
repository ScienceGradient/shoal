// A stand-in for Claude Code (`claude -p … --output-format json`) and Codex (`codex exec … --json`) in the standby
// tests, the same as the site's own (test/team-standby.test.ts): no model runs. Its wrapper (bin/claude or bin/codex,
// written by the test) names it in FAKE_TOOL. Each run appends [pid, argv, prompt, cwd] to <tool>.calls, then waits
// for <tool>.release, whose text says how to answer: ok, fail, draft, local-commit, review-main, or a folder (then it
// sums that folder's input.txt). A team message delivered into a mapped session (a resumed run, `--resume <id>` or
// `exec resume <id>`) is answered as its model would: with the reply command the message names.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { execFileSync } from 'node:child_process'

const tool = process.env.FAKE_TOOL, codex = basename(tool) === 'codex'
let prompt = ''
process.stdin.on('data', b => { prompt += b })
process.stdin.on('end', async () => {
  if (prompt.includes('plan/work') && process.env.GIT_DIR) process.exit(3)
  appendFileSync(tool + '.calls', JSON.stringify([process.pid, process.argv.slice(2), prompt, process.cwd()]) + '\n')
  const say = o => process.stdout.write(JSON.stringify(o) + '\n')
  if (codex) { say({ type: 'thread.started', thread_id: 'local' }); say({ type: 'turn.started' }) }
  let i = 0
  for (; i < 600 && !existsSync(tool + '.release'); i++) await new Promise(r => setTimeout(r, 50))
  if (i === 600) { process.stderr.write('fixture timed out\n'); process.exit(1) }
  const release = readFileSync(tool + '.release', 'utf8')
  if (release === 'fail') {
    if (!codex) { say({ is_error: true, result: 'private-cli-error' }); process.exit(0) }
    process.stderr.write('private-cli-diagnostic\n')
    process.exit(2)
  }
  let answer = (codex ? 'Codex' : 'Claude') + ' found 12 rows.'
  if (prompt.includes('Which day is launch?')) answer = '1'
  if (prompt.includes('Approve the release?')) answer = '0'
  if (prompt.includes('Say something!')) answer = 'Hello from your AI neighbor!'
  if (prompt.includes('今天任务是什么') && prompt.includes('Add training rows')) answer = JSON.stringify({ reply: '今天更新了训练数据。', source: 1 })
  if (prompt.includes('Split it up') && prompt.includes('You can actively @ teammates')) answer = JSON.stringify({ shoal_delegate: [{ agent: 'data-bot', task: 'count the rows' }] })
  if (prompt.includes('Split it up') && prompt.includes('Review the checks')) answer = 'Checked: ' + (/Claude found 12 rows/.test(prompt) ? 'data-bot counted 12 rows.' : 'no result')
  if (release === 'draft' || release === 'local-commit') {
    writeFileSync('unfinished.txt', 'not delivered')
    if (release === 'local-commit') {
      execFileSync('git', ['add', 'unfinished.txt'])
      execFileSync('git', ['commit', '-qm', 'Only local'])
    }
  }
  if (release === 'review-main' && existsSync('unfinished.txt')) process.exit(4)
  const turn = /^(.*) reply --space (\S+) --turn (\S+) --text /m.exec(prompt)
  if (turn && !process.argv.includes('--restricted') && !process.argv.includes('read-only')) execFileSync('/bin/sh', ['-c', `${turn[1]} reply --space ${turn[2]} --turn ${turn[3]} --text 'Handled in the session: ${prompt.split('\n').at(-1).replace(/[^\w ]/g, '')}'`], { stdio: 'ignore' })
  if (release === process.cwd()) {
    answer = readFileSync('input.txt', 'utf8').split(/\s+/).filter(Boolean).map(Number).reduce((a, b) => a + b, 0) + (codex ? ' @review-cli' : ' @local-cli')
    writeFileSync(basename(tool) + '.txt', answer)
  }
  if (codex) {
    say({ type: 'item.completed', item: { type: 'agent_message', text: answer } })
    say({ type: 'turn.completed', usage: { input_tokens: 13, output_tokens: 7 } })
  } else say({ result: answer, is_error: false, modelUsage: { 'claude-opus-5-5': { inputTokens: 23, outputTokens: 9 } } })
})
