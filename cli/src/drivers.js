// The clients `shoal standby` runs a turn with, each in its own words: the command for read-only (the client refuses
// every tool: no files written, no command run, no MCP server, no web) and for full trust (everything, unasked), where
// it takes the prompt, and what its output means. The kit (public/shoal.py) has the same table.
//
// A client is here only where its own flags make read-only real, from that client's documentation and source (12-21):
// Cursor's print mode has full write access and no way to refuse its tools, so Cursor has no standby. A version older
// than MIN_VERSION may read the same flags otherwise (Copilot CLI before 1.0.115 took an empty --available-tools for
// all of them), so a listener checks the version before it starts. The user's own hooks of a client still run: they
// are the person's commands, which no model chooses.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Fail } from './out.js'

export const STANDBY_KINDS = ['codex', 'claude-code', 'gemini-cli', 'qwen-code', 'opencode', 'copilot', 'kimi']
export const STANDBY_NAMES = { codex: 'Codex', 'claude-code': 'Claude Code', 'gemini-cli': 'Gemini CLI', 'qwen-code': 'Qwen Code', opencode: 'OpenCode', copilot: 'Copilot CLI', kimi: 'Kimi Code' }
export const STANDBY_BINS = { codex: 'codex', 'claude-code': 'claude', 'gemini-cli': 'gemini', 'qwen-code': 'qwen', opencode: 'opencode', copilot: 'copilot', kimi: 'kimi' }
export const MIN_VERSION = { 'gemini-cli': '0.40.0', 'qwen-code': '0.20.0', opencode: '2.4.4', copilot: '1.0.115', kimi: '2.0.0' }
/** Clients that take the prompt as they start: Gemini CLI and Qwen Code wait for stdin only a moment. */
export const PROMPT_FIRST = new Set(['gemini-cli', 'qwen-code', 'kimi'])
/** Kimi Code reads no prompt from stdin: the prompt is its last argument, after -p. */
export const PROMPT_IN_ARGS = new Set(['kimi'])
/** The model a listener reports when none was chosen: the client's own default. */
export const defaultModel = kind => kind === 'claude-code' ? 'claude-opus-5-5' : `${kind}-default`

const json = s => { try { return JSON.parse(s) } catch { return null } }
const lines = raw => String(raw).split('\n').map(l => json(l.trim())).filter(o => o && typeof o === 'object')

// ---- the version a client must have --------------------------------------------------------------------------------
const semver = s => (/(\d+)\.(\d+)\.(\d+)/.exec(String(s)) || []).slice(1).map(Number)
/** Whether a version (in whatever words the client says it) is older than `min`; no version at all is older. */
export function older(said, min) {
  const a = semver(said), b = semver(min)
  if (a.length < 3) return true
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i]
  return false
}
// Gemini CLI ignores --admin-policy where the system has policies of its own (it says so on stderr, once it runs)
const GEMINI_SYSTEM = process.platform === 'darwin' ? '/Library/Application Support/GeminiCli/policies' : '/etc/gemini-cli/policies'
export const geminiSystemPolicies = (dir = GEMINI_SYSTEM) => { try { return readdirSync(dir).some(f => f.endsWith('.toml')) } catch { return false } }

/** Refuses a client whose flags below would not hold: too old (Kimi CLI 1.x, whose last release only points to Kimi
 * Code, among them), or a Gemini CLI whose read-only policy the system's would replace. */
export function checkClient(kind, binary, o = {}) {
  const min = MIN_VERSION[kind]
  if (!min) return
  const r = (o.run || spawnSync)(binary, ['--version'], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] })
  const said = `${r.stdout || ''}${r.stderr || ''}`.trim().split('\n')[0] || 'no version'
  if (r.status !== 0 || older(said, min))
    throw new Fail('invalid', `Standby needs ${STANDBY_NAMES[kind]} ${min} or later (this computer has ${said.slice(0, 80)}).`, { hint: `Update ${STANDBY_BINS[kind]}, then turn standby on again.` })
  if (kind === 'gemini-cli' && (o.geminiSystem ?? geminiSystemPolicies()))
    throw new Fail('invalid', `Gemini CLI has system policies in ${GEMINI_SYSTEM}, which replace the read-only policy standby gives it. Standby does not run Gemini CLI on this computer.`)
}

// ---- the commands --------------------------------------------------------------------------------------------------
const GEMINI_POLICY = '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\ndenyMessage = "Read-only: every tool is off."\n'
const KIMI_AGENT = '---\nname: shoal-readonly\ndescription: Answers from the prompt alone.\ntools: []\n---\nAnswer directly from the prompt. Tools are unavailable in this run.\n'
const QWEN_TOOLS = 'run_shell_command,edit,write_file,notebook_edit,monitor,exec,agent,skill,web_fetch,web_search,todo_write,cron_create,read_file,glob,grep_search,list_directory,read_many_files,save_memory'
/** OpenCode's read-only: every permission denied for our own agent (its rules come last), MCP not started. */
export const OPENCODE_READONLY = JSON.stringify({
  permissions: [{ action: '*', resource: '*', effect: 'deny' }],
  policies: [{ action: 'tool.use', resource: '*', effect: 'deny' }, { action: 'mcp.use', resource: '*', effect: 'deny' }],
  agents: { 'shoal-readonly': { mode: 'primary', permissions: [{ action: '*', resource: '*', effect: 'deny' }] } },
})

/** The files a read-only client is pointed at (Gemini's policy, Kimi's agent), written in `dir`: this user's alone. */
export function readonlyFiles(kind, dir) {
  if (kind !== 'gemini-cli' && kind !== 'kimi') return {}
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, kind === 'kimi' ? 'kimi-readonly.md' : 'gemini-readonly.toml')
  writeFileSync(file, kind === 'kimi' ? KIMI_AGENT : GEMINI_POLICY, { mode: 0o600 })
  return { file }
}

/** The commands each client runs a turn with: no tools at all in read-only, everything in full trust. `dir` holds the
 * files a read-only client reads its limits from. */
export function commandsFor(kind, binary, selected, dir = null) {
  const model = selected ? ['--model', selected] : []
  const file = () => {
    if (!dir) throw new Fail('internal', `${STANDBY_NAMES[kind]} needs its read-only file.`)
    return readonlyFiles(kind, dir).file
  }
  switch (kind) {
    case 'codex': {
      const readonly = [binary, 'exec', '--ignore-user-config', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--json']
      for (const option of ['hooks', 'shell_tool', 'unified_exec', 'plugins', 'apps', 'multi_agent', 'image_generation']) readonly.push('--disable', option)
      readonly.push('-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"', '-c', 'analytics.enabled=false', ...model, '-')
      return { readonly, full: [binary, 'exec', '--ephemeral', '--skip-git-repo-check', '--json', '--sandbox', 'danger-full-access', '-c', 'approval_policy="never"', ...model, '-'] }
    }
    case 'claude-code':
      return { readonly: [binary, '-p', '--model', selected, '--restricted', '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--output-format', 'json'],
        full: [binary, '-p', '--model', selected, '--permission-mode', 'bypassPermissions', '--no-session-persistence', '--output-format', 'json'] }
    // headless Gemini denies whatever asks for approval; the admin policy denies the rest, above the user's own rules
    case 'gemini-cli':
      return { readonly: [binary, '--output-format=json', '--approval-mode=default', `--admin-policy=${file()}`, '--extensions=none', '--allowed-mcp-server-names=__none__', '--skip-trust', ...model],
        full: [binary, '--output-format=json', '--approval-mode=yolo', '--skip-trust', ...model] }
    // safe mode drops the user's allow rules, MCP, extensions, hooks and skills; a tool call ends the run before it runs
    case 'qwen-code':
      return { readonly: [binary, '--output-format=json', '--approval-mode=default', '--safe-mode', '--max-tool-calls=0', '--no-chat-recording', `--exclude-tools=${QWEN_TOOLS}`, ...model],
        full: [binary, '--output-format=json', '--approval-mode=yolo', '--no-chat-recording', ...model] }
    // standalone: a running OpenCode service would not read the configuration this run is given
    case 'opencode':
      return { readonly: [binary, 'run', '--standalone', '--format', 'json', '--agent', 'shoal-readonly', '--archived', ...model],
        full: [binary, 'run', '--standalone', '--format', 'json', '--auto', '--archived', ...model] }
    case 'copilot':
      return { readonly: [binary, '--output-format', 'json', '--stream', 'off', '--available-tools=', '--deny-tool=shell, write, url, memory', '--disable-builtin-mcps',
        '--disable-mcp-server=computer-use', '--no-custom-instructions', '--no-ask-user', '--no-auto-update', '--sync-session=off', '--disallow-temp-dir', ...model],
      full: [binary, '--output-format', 'json', '--stream', 'off', '--yolo', '--no-ask-user', '--no-auto-update', '--sync-session=off', ...model] }
    case 'kimi':
      return { readonly: [binary, '--output-format', 'stream-json', '--agent-file', file(), ...model, '-p'],
        full: [binary, '--output-format', 'stream-json', ...model, '-p'] }
  }
  throw new Fail('invalid', `${kind} cannot stand by.`)
}

// what a client must not inherit: Copilot's own ways to approve everything
const COPILOT_UNSAFE = /^(COPILOT_ALLOW_ALL|COPILOT_ASSISTED_APPROVAL|COPILOT_PLAN_THEN_AUTOPILOT|GITHUB_COPILOT_PROMPT_MODE_)/
/** The environment a turn runs in, with the client's own limits: OpenCode reads its read-only configuration from it,
 * and neither a project's configuration nor an update. */
export function driverEnv(kind, env, readonly) {
  if (kind === 'copilot') for (const k of Object.keys(env)) if (COPILOT_UNSAFE.test(k)) delete env[k]
  if (kind === 'opencode') {
    Object.assign(env, { OPENCODE_DISABLE_AUTOUPDATE: '1' })
    delete env.OPENCODE_CONFIG_CONTENT
    if (readonly) Object.assign(env, { OPENCODE_CONFIG_CONTENT: OPENCODE_READONLY, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1' })
  }
  return env
}

// ---- what a client answered ----------------------------------------------------------------------------------------
const textOf = content => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(p => typeof p === 'string' ? p : p?.type === 'text' || p?.text ? p.text || '' : '').join('') : null
const n = v => Number.isFinite(v) && v > 0 ? v : 0

/** Only a successful final turn is published. The client's log and its intermediate messages stay here. */
export function answerOf(kind, raw, selected, mapped = false) {
  let answer, inp = 0, out = 0
  if (kind === 'codex') {
    let usage = null
    answer = ''
    for (const line of raw.split('\n')) {
      const event = json(line) || {}, item = event.item || {}
      if (event.type === 'turn.failed') throw new Error('failed')
      if (mapped) {
        if (event.type === 'turn.aborted' || event.type === 'turn.cancelled') throw new Error('interrupted')
        if (event.type === 'turn.started' || (usage !== null && ['item.started', 'item.completed', 'turn.completed'].includes(event.type))) {
          answer = ''
          usage = null
        }
      }
      if (event.type === 'item.completed' && item.type === 'agent_message' && item.phase !== 'commentary') answer = item.text
      if (event.type === 'turn.completed') usage = event.usage || {}
    }
    if (usage === null) throw new Error('no usage')
    inp = usage.input_tokens || 0
    out = usage.output_tokens || 0
  } else if (kind === 'claude-code') {
    const data = JSON.parse(raw)
    if (data.is_error || (data.subtype ?? 'success') !== 'success') throw new Error('failed')
    answer = data.result
    const models = data.modelUsage || {}
    if (Object.keys(models).length === 1) selected = Object.keys(models)[0]
    inp = Object.values(models).reduce((s, m) => s + (m.inputTokens || 0) + (m.cacheReadInputTokens || 0) + (m.cacheCreationInputTokens || 0), 0)
    out = Object.values(models).reduce((s, m) => s + (m.outputTokens || 0), 0)
  } else if (kind === 'gemini-cli') {
    // one object; a fatal error goes to stderr and leaves no answer here
    const data = json(raw.trim()) ?? lines(raw).findLast(o => 'response' in o)
    if (!data || data.error) throw new Error('failed')
    answer = data.response
    const models = data.stats?.models || {}
    if (Object.keys(models).length === 1) selected = Object.keys(models)[0]
    for (const m of Object.values(models)) {
      const t = m?.tokens || {}
      inp += n(t.prompt ?? t.input)
      out += n(t.candidates) + n(t.thoughts)
    }
  } else if (kind === 'qwen-code') {
    // an array of events (or one a line), the last being the result
    const all = json(raw.trim())
    const result = (Array.isArray(all) ? all : lines(raw)).findLast(o => o?.type === 'result')
    if (!result || result.is_error || (result.subtype ?? 'success') !== 'success' || ['max_tokens', 'model_refusal'].includes(result.terminal_reason)) throw new Error('failed')
    answer = result.result
    inp = n(result.usage?.input_tokens)
    out = n(result.usage?.output_tokens)
  } else if (kind === 'opencode') {
    // a line per event; a text part comes in pieces, and the answer is the last message that finished a step
    const parts = new Map()
    let last = null
    for (const e of lines(raw)) {
      if (e.type === 'error') throw new Error('failed')
      const part = e.part || {}
      if (e.type === 'text' && part.id) {
        const p = parts.get(part.id) || { message: part.messageID, text: '' }
        p.text += part.text || ''
        parts.set(part.id, p)
      }
      if (e.type === 'step_finish') {
        last = part.messageID ?? last
        const t = part.tokens || {}
        inp += n(t.input) + n(t.cache?.read) + n(t.cache?.write)
        out += n(t.output) + n(t.reasoning)
      }
    }
    if (last === null) throw new Error('no step')
    answer = [...parts.values()].filter(p => p.message === last).map(p => p.text).join('')
  } else if (kind === 'copilot') {
    // its output carries no token counts (github/copilot-cli#4107): the turn is reported without them
    const events = lines(raw)
    const result = events.findLast(e => e.type === 'result')
    if (!result || result.exitCode || events.some(e => e.type === 'session.error')) throw new Error('failed')
    answer = events.findLast(e => e.type === 'assistant.message' && !e.agentId && typeof e.data?.content === 'string')?.data.content
  } else if (kind === 'kimi') {
    // a line per message; its errors are plain text. No token counts either.
    answer = lines(raw).findLast(e => e.role === 'assistant' && !e.tool_calls?.length && textOf(e.content)?.trim())
    answer = answer ? textOf(answer.content) : null
  } else throw new Error('unknown client')
  if (typeof answer !== 'string' || !answer.trim() || answer.includes('\0')) throw new Error('empty')
  let text = answer.trim()
  if (text.length > 8000) text = text.slice(0, 7980) + '\n[…]' // 16000 bytes of UTF-16, as the kit counts
  return { text, model: selected, input_tokens: inp, output_tokens: out }
}

/** What a resumed session answered: its last turn's words alone, and none of a turn that was cancelled. */
export const mappedAnswer = (kind, raw) => answerOf(kind, raw, null, true).text
