// The author check: people author the commits in this repository. It fails when a commit in the range is authored
// or committed by a bot or an AI tool, or when a commit message or the pull request's description (PR_BODY) has an
// AI co-author line or a "Generated with" line.
//
//   node .github/scripts/check-authors.mjs                      checks origin/main..HEAD
//   PR_BODY="$(cat body.md)" node .github/scripts/check-authors.mjs <base>..<head>

import { execFileSync } from 'node:child_process'

const range = process.argv[2] || 'origin/main..HEAD'
const AI_LINES = [/co-authored-by:.*(claude|anthropic|codex|openai|copilot|cursor|gemini|devin)/i, /generated with/i]
const BOT = /\[bot\]/i
const AI_ADDRESS = /^(noreply@anthropic\.com|noreply@openai\.com|cursoragent@cursor\.com|\d+\+(copilot|claude)@users\.noreply\.github\.com)$/i

const aiLine = line => AI_LINES.some(re => re.test(line))
const found = []

const log = execFileSync('git', ['log', '-z', '--format=%h%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B', range], { encoding: 'utf8' })
const commits = log.split('\0').filter(Boolean)
for (const record of commits) {
  const [sha, authorName, authorEmail, committerName, committerEmail, ...rest] = record.split('\x1f')
  const lines = rest.join('\x1f').split(/\r?\n/)
  const at = `${sha} "${lines[0]}"`
  for (const [role, name, email] of [['author', authorName, authorEmail], ['committer', committerName, committerEmail]]) {
    if (BOT.test(name) || BOT.test(email) || AI_ADDRESS.test(email)) found.push(`${at}: its ${role} is ${name} <${email}>`)
  }
  for (const line of lines) if (aiLine(line)) found.push(`${at}: "${line.trim()}"`)
}
for (const line of (process.env.PR_BODY || '').split(/\r?\n/)) {
  if (aiLine(line)) found.push(`the pull request's description: "${line.trim()}"`)
}

if (found.length === 0) {
  console.log(`${commits.length} commit(s) checked: people author them, and nothing credits an AI tool or a bot.`)
} else {
  if (process.env.GITHUB_ACTIONS) {
    console.log('::error title=Author check::A commit or the description credits an AI tool or a bot. The log says which, and how to fix it.')
  }
  console.log(`People author the commits in this repository. Tools may help, but they are not credited. Found:
${found.map(f => `  - ${f}`).join('\n')}

To fix it:
  - A line in a commit message: reword that commit (git commit --amend for the last one; git rebase -i origin/main
    and mark it "reword" for an earlier one), then git push --force-with-lease.
  - A commit by a bot or an AI tool: make yourself its author and committer, with
    git rebase origin/main --exec "git commit --amend --no-edit --reset-author", then git push --force-with-lease.
  - A line in the pull request's description: edit the description. This check runs again.
This repository's settings keep these lines out for Claude Code (.claude/settings.json), Copilot CLI
(.github/copilot/settings.json) and VS Code (.vscode/settings.json). For another tool, turn off its commit attribution.`)
  process.exitCode = 1
}
