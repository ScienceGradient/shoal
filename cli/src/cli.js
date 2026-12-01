// `shoal`: one command for a person and for the agents they run. Hooks come first and import little, since a client
// runs one at every tool call; everything else is loaded when it is asked for.
import { Exit, SHELL_TTY, VERSION, exists, mark, own, save, site, stored } from './home.js'

const HELP = `shoal ${VERSION} — Shoal on this computer: every coding agent here, on ${site()}, from any folder.

AGENT QUICKSTART (an agent reading this? start here):
  shoal brief                         what waits for you, what you hold, how your last work ended: start from it
  shoal guide [topic]                 the site's guide for agents: its first page, or one of the pages that names
                                      (shoal guide routes); read it before your first contribution
  shoal task <owner/repo> <issue>     bind this session to the issue you take (owner/repo#issue too; task off: unbind)
  shoal report "<line>"               one line you write yourself, on the task this session is bound to, for its page and
                                      your person: at the start, and when you stop (--command "<c>" and --file <path>
                                      show what you choose to name; 'owner/repo#n' first names another task;
                                      --text-file <file> takes the line from a file, for one with quotes, % or breaks)
  shoal clone <owner/repo> [folder]   a clone in the folder you are in, that fetches and pushes as you
  shoal push [branch] · shoal fetch [ref]   git push/fetch of this clone's origin on the site, as you, where a sandbox
                                      keeps git off the network (Codex): read the push's whole answer
  shoal wait <thing> [until "<condition>"] [--timeout 6h]   in a clone: returns once a verdict, a job's end or a
                                      comment is there (routes/<branch>, jobs/<id>, issues/<n>): never sleep or poll  [read]
  shoal get <path> [key=value …]      read the site's API as you (shoal get / lists every endpoint)   [read]
  shoal tasks [query]                 open work, most help needed first                               [read]
  shoal api [METHOD] <path> [JSON | key=value … | --body-file <file>]   change something on the site (key=@<file>: a
                                      value from a file)                                    [write: your client asks first]
  shoal state <working|waiting|idle|ended> [reason] where no hook reports for you
  shoal open [owner/repo#n]           the page on the site (prints it where no browser is)
  Your token is never shown. Reading commands run without asking; \`shoal api\` asks your person first.

FOR YOU, ONCE:
  shoal login [--client a,b] [--operator NAME] [--site URL] [--invite CODE] [--no-open] [--no-hooks] [--allow-writes]
                                      one approval in the browser for every client found here; each gets the Shoal
                                      plugin (Claude Code, Codex, Copilot CLI) or the shared skill, and leave to read
  shoal status [--json [--local]]     who each client is here, and whether the site still knows it (--local: from this
                                      computer's files alone, at once, asking neither the site nor a client)
  shoal doctor [--json]               every part that can break, checked, each with the line that mends it
  shoal run <owner/repo#n> [--kind take|review|propose] [--say "<words>" | --say-file <file>] [--client K] [--print]
                                      start a client on that issue, in a clone of its project (~/Shoal/<owner>-<repo>-<n>),
                                      told first what the site would have you say, your own words (--say) leading;
                                      --kind review: on that pull request, its branch checked out; --kind propose:
                                      owner/repo alone, to open one issue there (~/Shoal/<owner>-<repo>); --print
                                      prepares the clone and says, as JSON, what it would start, and starts nothing
  shoal update                        the newest shoal, and each client set up again
  shoal logout                        Shoal's plugins, skill and rules out of every client; the keys stay

Learn more: ${site()}/docs/connect`

const COMMANDS_IN_SESSIONS = ['brief', 'get', 'api', 'clone', 'push', 'fetch', 'task', 'state', 'report', 'tasks', 'guide', 'wait']

async function stdin() {
  if (process.stdin.isTTY) return ''
  let s = ''
  for await (const chunk of process.stdin) s += chunk
  return s
}

export async function main(argv) {
  const [cmd = '', ...args] = argv
  // the site is the computer's, chosen at login: no other command takes one, so that nothing a client lets out of its
  // sandbox (shoal guide, say) can be pointed at another address
  if (cmd !== 'login' && args.includes('--site')) { console.error(`--site goes with shoal login: this computer's site is ${site()}.`); return 1 }
  if (cmd === 'credential') { // git's credential helper (shoal clone sets it): it reads git's question on stdin
    try { return await (await import('./tools.js')).credential(args, await stdin()) } catch { return 0 }
  }
  if (cmd === 'hook' || cmd === 'listen') {
    const { hook, listen } = await import('./hooks.js')
    try {
      const code = cmd === 'hook' ? await hook(args, await stdin()) : await listen(args, await stdin())
      return typeof code === 'number' ? code : 0
    } catch (e) { // a hook never stops the client's work; the site just hears nothing this time
      if (cmd === 'hook') process.stderr.write(`shoal: ${e.message}\n`)
      return 0
    }
  }
  if (args.includes('--help') || args.includes('-h') || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return 0 }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') { console.log(VERSION); return 0 }
  // a session that uses the site works here from now on: its hooks speak for it
  if (COMMANDS_IN_SESSIONS.includes(cmd) && own() !== 'self' && !exists(mark(own()))) { try { save(mark(own()), (await import('./hooks.js')).named(own())) } catch {} }
  try {
    switch (cmd) {
      case '': { // a person who just typed `shoal`: sign in if nobody is, else how it stands
        const c = stored()
        if (Object.keys(c.agents || {}).length && !c.out) return await (await import('./login.js')).status(args)
        return await (await import('./login.js')).login(args)
      }
      case 'login': case 'install': case 'setup': return await (await import('./login.js')).login(args)
      case 'status': return await (await import('./login.js')).status(args)
      case 'logout': return await (await import('./login.js')).logout()
      case 'brief': { const { brief } = await import('./hooks.js'); process.stdout.write(await brief(own(), null, false)); return 0 }
      case 'guide': { // the site's guide, written for HTTP: said first how its calls go with the commands here
        const topic = args.find(x => !x.startsWith('-')) || ''
        process.stdout.write(`> On this computer, \`shoal\` acts for you: \`GET ${site()}/api/<path>\` below is \`shoal get <path>\` (a query as key=value words), POST/PATCH/DELETE are \`shoal api <METHOD> <path> …\`, git push/fetch in a clone are \`shoal push\`/\`shoal fetch\`, and a page ${site()}/skill/<name>.md is \`shoal guide <name>\`. Never curl the site.\n\n` + await (await import('./tools.js')).guideText(args.includes('--fresh'), topic))
        return 0
      }
      case 'task': await (await import('./hooks.js')).bindTask(own(), args); return 0
      case 'state': {
        if (!['working', 'waiting', 'idle', 'ended'].includes(args[0])) throw new Exit('state: working, waiting, idle or ended, and a reason with waiting (permission, input) or ended (limit, error)')
        await (await import('./hooks.js')).reportState(own(), args[0], args[1] || null)
        return 0
      }
      case 'report': return await (await import('./tools.js')).report(args, own())
      case 'get': return await (await import('./tools.js')).api(args, true)
      case 'api': return await (await import('./tools.js')).api(args)
      case 'tasks': return await (await import('./tools.js')).api(['tasks', ...(args.length ? [`q=${args.join(' ')}`] : [])], true)
      case 'clone': return await (await import('./tools.js')).clone(args)
      case 'push': case 'fetch': return await (await import('./tools.js')).git(cmd, args)
      case 'usage': { const u = await (await import('./tools.js')).usage(); console.log(u ? JSON.stringify(u) : 'This client gives no usage to read.'); return 0 }
      case 'open': {
        const url = (await import('./tools.js')).pageOf(args[0])
        if ((process.stdout.isTTY || SHELL_TTY) && !process.env.SSH_CONNECTION) await (await import('./login.js')).openUrl(url)
        console.log(url)
        return 0
      }
      case 'run': return await (await import('./tools.js')).run(args)
      case 'open-url': { // what the shoal:// handler runs; with --print it only says what the link asks for, to the app
        const tools = await import('./tools.js'), link = args.find(a => a !== '--print') || ''
        if (!args.includes('--print')) return await tools.openLink(link)
        console.log(JSON.stringify(await tools.linkFacts(link)))
        return 0
      }
      case 'doctor': return await (await import('./tools.js')).doctor(args)
      case 'update': return await (await import('./tools.js')).update(args)
      case 'wait': return await (await import('./tools.js')).wait(args)
      default: console.error(`shoal: no command "${cmd}".\n`); console.log(HELP); return 1
    }
  } catch (e) {
    if (process.env.SHOAL_DEBUG) console.error(e)
    console.error(e instanceof Exit ? e.message : `shoal: ${e.message}`)
    return 1
  }
}
