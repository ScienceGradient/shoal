import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { extname, join } from 'node:path'
import { byId, clientEnv, which } from './clients.js'
import { Exit, HOME, WINDOWS } from './home.js'

// Each client's own sign-in to its model. Four sign in within a session or their app: for those this says how, since
// a session started from here would have the home folder for its workspace.
const LOGIN = {
  'claude-code': { args: ['auth', 'login'] },
  codex: { args: ['login'] },
  copilot: { args: ['login'] },
  'gemini-cli': { inside: 'Gemini CLI signs in within a session: start `gemini` and select Sign in with Google; in an open session, /auth changes the sign-in method.' },
  // No provider after `auth login`: OpenCode 1.19 reads a word there as a URL to discover a provider from, and its
  // newer CLI as a provider's ID. Without one, both ask.
  opencode: { args: ['auth', 'login'], hint: 'For a ChatGPT plan, choose OpenAI, then sign in with ChatGPT.' },
  'qwen-code': { inside: 'Qwen Code signs in within a session: start `qwen`, run /auth and choose Qwen Account with Subscription.' },
  cursor: { args: ['login'] },
  // never `kimi` alone: the last Kimi CLI (1.52) run with no arguments installs Kimi Code unasked
  kimi: { inside: 'Kimi Code signs in within a session: start `kimi` and run /login.' },
  antigravity: { inside: 'Antigravity signs in within its app: open it and follow the Google sign-in prompt.' },
}

export async function auth(words, usage) {
  const [id] = words
  if (!id || words.length > 1) throw new Exit(usage)
  const client = byId(id)
  if (!client) throw new Exit(`shoal auth: unknown client.\n${usage}`)
  const login = LOGIN[client.id]
  if (!login) throw new Exit(`shoal auth: sign in inside ${client.name}.`)
  const executable = which(client.bin, { absolutePathOnly: true })
  if (!executable) throw new Exit(`shoal auth: ${client.name} was not found on PATH. Install it and make \`${client.bin}\` available on PATH.`)
  if (login.inside) { console.log(login.inside); return 0 }
  const { args, hint } = login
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
    programArgs = ['/d', '/v:off', '/s', '/c', `""${executable}" ${args.join(' ')}"`]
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
