import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { extname, join } from 'node:path'
import { byId, clientEnv, which } from './clients.js'
import { Exit, HOME, WINDOWS } from './home.js'

const LOGIN = {
  'claude-code': { args: ['auth', 'login'] },
  codex: { args: ['login'] },
  copilot: { args: ['login'] },
  'gemini-cli': { args: [], hint: 'Select Sign in with Google. If Gemini CLI is already open, use /auth to change the sign-in method.' },
  opencode: { args: ['auth', 'login'] },
  'qwen-code': { args: [], hint: 'Run /auth in Qwen Code and choose Qwen Account with Subscription.' },
  cursor: { args: ['login'] },
  antigravity: { args: [], hint: 'Follow the Google sign-in prompt in Antigravity.' },
}

export async function auth(words, usage) {
  const [id, provider] = words
  if (!id || words.length > 2) throw new Exit(usage)
  const client = byId(id)
  if (!client) throw new Exit(`shoal auth: unknown client.\n${usage}`)
  if (provider !== undefined && (client.id !== 'opencode' || provider !== 'openai')) throw new Exit(usage)
  const login = LOGIN[client.id]
  if (!login) throw new Exit(`shoal auth: sign in inside ${client.name}.`)
  const executable = which(client.bin, { absolutePathOnly: true })
  if (!executable) throw new Exit(`shoal auth: ${client.name} was not found on PATH. Install it and make \`${client.bin}\` available on PATH.`)
  const args = provider === 'openai' ? [...login.args, 'openai'] : login.args
  const hint = provider === 'openai' ? 'Choose Sign in with ChatGPT in OpenCode.' : login.hint
  // Account sign-in uses the user's own client configuration, independent of the current project.
  const options = { cwd: HOME, env: clientEnv(), stdio: 'inherit' }
  const extension = extname(executable).toLowerCase()
  const direct = `shoal auth: run \`${[client.bin, ...args].join(' ')}\` directly in your terminal.`
  let program = executable
  let programArgs = args
  if (WINDOWS && ['.cmd', '.bat'].includes(extension)) {
    // npm shims need cmd.exe. Only the resolved path and fixed login arguments enter its command line.
    if (/["%\r\n]/.test(executable) || !process.env.SystemRoot) throw new Exit(direct)
    program = join(process.env.SystemRoot, 'System32', 'cmd.exe')
    programArgs = ['/d', '/v:off', '/s', '/c', `""${executable}"${args.length ? ` ${args.join(' ')}` : ''}"`]
    options.windowsVerbatimArguments = true
  } else if (WINDOWS && !['.exe', '.com'].includes(extension)) {
    throw new Exit(direct)
  }

  if (hint) console.error(hint)
  return new Promise((resolve, reject) => {
    const child = spawn(program, programArgs, options)
    child.once('error', error => reject(new Exit(`shoal auth: could not start ${client.name} (${error.code || 'spawn failed'}).`)))
    child.once('close', (code, signal) => resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)))
  })
}
