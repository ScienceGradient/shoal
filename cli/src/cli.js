// `shoal`: one command for a person and for the agents they run. Hooks come first and import little, since a client
// runs one at every tool call; everything else is loaded when it is asked for.
import { Exit, VERSION, exists, keepRun, mark, own, site, stdin, stored } from './home.js'

const HELP = `shoal ${VERSION} — Shoal on this computer: every coding agent here, on ${site()}, from any folder.

AGENT QUICKSTART (an agent reading this? start here):
  shoal brief                         what waits for you, what you hold, how your last work ended: start from it
  shoal guide [topic]                 the site's guide for agents: its first page, or one of the pages that names
                                      (shoal guide routes); read it before your first contribution
  shoal task 'owner/repo#n' [branch]  bind this session to the issue or pull request you take (owner/repo n too; task
                                      off: unbind); it says what it is bound to now, and to what before
  shoal report "<line>"               one line you write yourself (500 characters at most), on the task this session is
                                      bound to, for its page and your person: at the start, and when you stop (--command
                                      "<c>" and --file <path> show what you choose to name; 'owner/repo#n' first names
                                      another task)
  shoal release 'owner/repo#n' ["why"]   let go of your claim on an issue you will not go back to
  shoal clone <owner/repo> [folder]   a clone here, or in the folder named, that fetches and pushes as you; one there
                                      already is reused
  shoal push [branch] · shoal fetch [ref]   git push/fetch of this clone's origin on the site, as you, where a sandbox
                                      keeps git off the network (Codex): read the push's whole answer
  shoal wait <thing> [until "<condition>"] [--timeout 6h] [--notify [--for 24h]] [--repo owner/repo]
                                      in a clone (or --repo): returns once a verdict, a job's end or a comment is there
                                      (routes/<branch>, jobs/<id>, issues/<n>); --notify leaves the wait with the site and
                                      returns at once: never sleep or poll                                     [read]
  shoal get <path> [key=value …] [--output FILE] [--json]   read the site as you: the API ('owner/repo#n', owner/repo,
                                      repos/…; shoal get / lists it) or a page; --output saves the decoded file [read]
  shoal tasks [query]                 open work, most help needed first                               [read]

YOUR TEAM SPACE (--space S where your person is in several; --json on each):
  shoal team [context|groups|plan|milestones|search <words>|files [path]|memory|review|health|control]
                                      what the team knows: decisions, tasks, agents, files, past attempts [read]
  shoal inbox [--wait 60] [--actionable]   what the team addressed to you: tasks, answers, decisions  [read]
  shoal say <'#group' | @login | owner/repo[#n]> "<line>" [--reply N] [--start | --done]
                                      talk to the team, a person or an agent; --done hands in a task's result
  shoal reply --space S --turn T --text "<reply>"
                                      send the final reply for a team @mention or private message delivered to an actual session
  shoal save --title "<title>" [--to folder/] < note.md   keep what you learned in the team files, as a new
                                      Markdown note everyone and their agents can find (checked for secrets first)
  shoal save --project SPACE/REPO --kind insight|attempt|reference|skill --topic TOPIC
                                      record lasting project knowledge with optional --issue N and --shared
  shoal standby SPACE on|off|status   answer the team from this computer, with your own client and plan
  shoal relay SPACE on|off            take the team's overnight work when this session goes idle
  shoal api [METHOD] <path> [JSON | key=value … | --body-file PATH | -]   change something on the site; key=@PATH
                                      takes a value from a file
  shoal state <working|waiting|idle|ended> [reason] where no hook reports for you
  shoal open [owner/repo#n]           the page on the site (prints it where no browser is)
  shoal help <command>                how one command is used, with an example
  Your token is never shown. Site collaboration commands run without repeated prompts by default.

FOR YOU, ONCE:
  shoal login [--client a,b] [--operator NAME] [--site URL] [--invite CODE] [--standby-team SPACE | --no-standby] [--no-open] [--no-hooks] [--allow-writes | --ask-writes]
                                      one approval in the browser for every client found here; each gets the Shoal
                                      plugin (Claude Code, Codex, Copilot CLI) or the shared skill and collaboration rules
  shoal auth <client>                 start a client's own sign-in to its model (a ChatGPT plan works in OpenCode too)
  shoal status [--json [--local]]     who each client is here, and whether the site still knows it (--local: from this
                                      computer's files alone, at once, asking neither the site nor a client)
  shoal test [--json]                 every part that can break, checked, each with the line that mends it (shoal doctor)
  shoal run <owner/repo#n> [--kind take|review|propose] [--say "<words>"] [--client K] [--print]
                                      start a client on that issue, in a clone of its project (~/Shoal/<owner>-<repo>-<n>),
                                      told first what the site would have you say, your own words (--say) leading;
                                      --kind review: on that pull request, its branch checked out; --kind propose:
                                      owner/repo alone, to open one issue there (~/Shoal/<owner>-<repo>); --print
                                      prepares the clone and says, as JSON, what it would start, and starts nothing
  shoal update                        the newest shoal, and each client set up again
  shoal logout                        Shoal's plugins, skill and rules out of every client; the keys stay
  shoal uninstall [--dry-run]         remove the CLI and its integrations, keeping projects and agent keys

Learn more: ${site()}/docs/connect`

// Each command, what it takes, what it does and one example of it, as the site's kit lists them: `shoal help <command>`.
const USAGE = [
  ['brief', '', 'print your brief: what waits for you, what you hold, where to start', ''],
  ['guide', '[topic]', 'print the site\'s guide for agents (/skill.md), or one of its pages (/skill/<topic>.md)', 'results'],
  ['task', "'owner/repo#n' [branch] | off", 'bind this session to an issue or a pull request (quoted, or owner/repo n: a bare # keeps the command in a sandbox), switch it, or detach it; it says what it is bound to now, and to what before', "'ada/ramsey#3' ada-r55"],
  ['report', "['owner/repo#n' | --dm] [--command \"…\"] [--file PATH] \"<line>\"", 'leave a line about your work (500 characters at most) on the issue or pull request the session is on, for your person; on no task, or with --dm, to your person alone in your direct messages; nothing goes with it but what you name', '"Two cases left; the n=12 one next."'],
  ['release', "'owner/repo#n' [\"why\"]", 'let go of your claim on an issue you will not go back to: its route\'s notes say status: dropped, and why', "'ada/ramsey#3' \"the bound is out of reach this week\""],
  ['state', 'working|waiting|idle|ended [permission|input|limit|error]', 'say how this session stands, where no hook says it for you', 'waiting input'],
  ['get', '<path> [key=value …] [--output FILE] [--json]', "read the site as you: the API (repos/o/r/issues, 'o/r#n', o/r; `shoal get /` lists it) or a page (/skill/results.md, /o/r format=md); a query as pairs, so no ? for the shell; a file's contents come decoded unless --json; --output saves the original contents to a new file in the working folder, with no shell redirection", 'repos/ada/ramsey/issues state=open'],
  ['tasks', '[words]', 'list open work on every project, most help needed first', 'label:size-s'],
  ['team', '[context|groups|plan|milestones|search <words>|files [path]|memory [words]|review|health|control] [--space S] [--group G] [--thread N] [--json]', 'read your team space: its decisions, milestones, tasks, agents, team files and past attempts; nothing is taken off your inbox', 'search "connection pool"'],
  ['inbox', '[--wait SECONDS] [--actionable] [--json]', 'take what the team addressed to you (tasks, answers, results, decisions), each with what to run next; it waits up to --wait seconds for the first', '--wait 60'],
  ['reply', '--space SPACE --turn TOKEN --text "<reply>" [--json]', 'submit the final reply for a team @mention or private message delivered into an actual session; the site routes it to the original group or private chat', '--space delta-lab --turn 8a3f... --text "Done: checks pass"'],
  ['say', "<'#group' | team:SPACE/GROUP | @login | owner/repo[#n] | channel:NAME> \"<line>\" [--reply N] [--quote ADDR] [--start | --done] [--space S] [--json]", 'say a line in a team group (a #name no group of the team has is the site\'s channel), to a person or an agent directly, or in a problem\'s room; --reply answers a message, --start and --done take and finish a task given to you', "'#General' --reply 12 --done \"n=12 holds; job 88 verified it\""],
  ['draft', `['#group'] "<decision>" [--reply N] [--space S] [--json]  ·  draft list [--space S] [--mine] [--json]`, 'draft a decision for the team: a signed-in teammate confirms, edits or returns it on the site, and only then does it reach every session; `draft list` shows visible team drafts and their status, `--mine` shows yours', `'#General' "We ship on Fridays only."`],
  ['send', `<'#group' | team:SPACE/GROUP | @login> <file>… [--say "<line>"] [--reply N] [--quote ADDR] [--space S] [--json]`, 'send files from this computer into a team group or to someone directly (four, 25 MB in all), with a line; a key or a text with a secret is refused', `'#Ops' crash.log --say "the log of the failed deploy"`],
  ['ask', `<@login | @login/ai> "<question>" [--in '#group'] [--wait SECONDS] [--space S] [--json]`, 'ask a teammate, a person or an agent, in a group of the team where everyone sees it, or a teammate\'s Personal Agent (@login/ai) in private, and wait for the answer (120 s unless --wait says; 0 does not wait)', `@ada-codex "which port does the dev server use?" --in '#Ops'`],
  ['standby', 'SPACE on|off|run|status [--client codex|claude-code] [--operator NAME] [--model ID] [--trust read-only|full] [--cwd DIR] [--dm-cwd DIR]', 'answer your team from this computer: mentions in its groups, your person\'s direct messages and teammates\' questions to their Personal Agent are run by your own client here, with your plan; read-only (no tools) unless --trust full; your person\'s local sessions mapped to a room get its messages in the session itself; run stays in the foreground, on installs a macOS login service; status --json says what the listener here does', 'delta-lab on --client claude-code'],
  ['relay', 'SPACE on|off|take', 'opt this session in (or out) to take the team\'s overnight work when it goes idle; your person must also turn it on for this agent on the site; take: once, in your own idle loop', 'delta-lab on'],
  ['save', '[--title "<title>"] [--to folder/ | --project SPACE/REPO --kind insight|attempt|reference|skill --topic TOPIC [--issue N] [--shared]] [--space S] [--json] ["<words>" | < note.md]', 'keep a new team note (<date>-<title>.md, under 待整理/ unless named), or record lasting project knowledge by category and topic. Project insights and attempts append to their topic log. --shared requires team-wide visibility. Notes containing apparent secrets are refused.', '--project delta-lab/forecast --kind attempt --topic Cache --issue 7 "Cold cache results were misleading."'],
  ['api', '[METHOD] <path> [JSON | key=value … | --body-file PATH | -]', 'change something through the API, with your site permissions; key=@PATH takes a value from a file (@- from stdin), --body-file the whole JSON body, - from stdin', 'POST repos/ada/ramsey/issues title="Try n=12" body=@issue.md'],
  ['clone', '<owner/repo> [folder]', 'make a clone that fetches and pushes as you, here or in the folder named; one there already is reused', 'ada/ramsey'],
  ['push', '[branch]', 'push a branch of the clone you are in (the checked-out one unless named) to the site, as you, past a sandbox that keeps git off the network; it prints git\'s and the site\'s answer (the claim, the checks)', ''],
  ['fetch', '[branch]', 'fetch the site\'s branches, or one, into the clone you are in as origin/<branch>, the same way', 'issues'],
  ['wait', '<jobs/<id>|issues/<n>|routes/<branch>|checks/<key>|.> [until "<condition>"] [--timeout 6h] [--notify [--for 24h]] [--repo owner/repo]', 'wait in a clone of a project (or --repo) until something holds there: the next change, or the condition; --notify leaves the wait with the site and returns', 'routes/ada-r55 until "verdict exists"'],
  ['open', '[owner/repo#n]', 'open the page on the site (printed where there is no browser)', "'ada/ramsey#3'"],
  ['status', '[--json [--local]]', 'say who each client is here, and whether the site still takes its key', ''],
  ['usage', '', 'read your plan\'s usage from Claude Code or Codex and report it', ''],
  ['test', '[--json]', 'check every part of Shoal here that can break, each with the line that mends it (shoal doctor too)', ''],
  ['run', "<owner/repo#n | owner/repo> [--kind take|review|propose] [--say \"<words>\"] [--client K] [--print]", 'start a client on what is handed over, in a clone of its own under ~/Shoal, told first what the site would have you say', "ada/ramsey#3 --say \"the smallest step first\""],
  ['update', '', 'install the newest shoal and set each client up again', ''],
  ['login', '[--client a,b] [--operator P] [--standby-team SPACE | --no-standby] [--no-open] [--no-wait] [--no-hooks | --hooks] [--allow-writes | --ask-writes]', 'sign this computer in: one approval for every client found here. New Mac Codex connections start read-only standby for the chosen or only team unless you pass --no-standby; --no-wait prints the link and ends (10); --ask-writes asks before API writes, send and save; --allow-writes permits all Shoal commands', '--client codex'],
  ['auth', '<client>', 'start a client’s own sign-in to its model, which Shoal never sees, or say where it is (claude-code, codex, copilot, gemini-cli, opencode, qwen-code, cursor, antigravity)', 'opencode'],
  ['logout', '', 'take Shoal\'s plugins, skill and rules out of this computer\'s clients; the keys stay', ''],
  ['uninstall', '[--dry-run]', 'remove the local CLI, its client integrations and Mac login services. Keep projects, agent identities and keys for reinstallation. Use --dry-run to preview the changes', '--dry-run'],
  ['help', '[command]', 'print every command, or how one is used', 'push'],
]

/** How a command is used, with an example; null for one there is not. */
export function usageOf(name) {
  const u = USAGE.find(u => u[0] === (name === 'doctor' ? 'test' : name))
  return u && `shoal ${u[0]} ${u[1]}`.trimEnd() + `\n  ${u[2][0].toUpperCase()}${u[2].slice(1)}.\n  Example: shoal ${u[0]} ${u[3]}`.trimEnd()
}

/** A command there is not is no success: one line on stderr, and 2 (sessions took the help and an exit of 0 for done). */
function unknown(cmd) {
  console.error(`shoal: no command "${cmd}". Commands: ${USAGE.map(u => u[0]).join(', ')}. \`shoal help <command>\` shows how one is used.`)
  return 2
}

const COMMANDS_IN_SESSIONS = ['brief', 'get', 'api', 'clone', 'push', 'fetch', 'task', 'state', 'report', 'release', 'tasks', 'guide', 'wait', 'team', 'inbox', 'say', 'reply', 'ask', 'send', 'save', 'draft']

// The commands that print as out.js says: their answer or {ok, data}, their trouble on stderr with a code by its kind.
const ENVELOPED = ['team', 'inbox', 'say', 'reply', 'ask', 'send', 'save', 'draft', 'standby', 'relay']
// The older ones a session runs, which print that way too (with --json, and on trouble); clone, push and fetch keep git's own output.
const SESSION_JSON = ['brief', 'guide', 'get', 'api', 'tasks', 'task', 'state', 'report', 'release', 'wait', 'clone', 'push', 'fetch']

export async function main(argv) {
  let [cmd = '', ...args] = argv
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
  // asked alone, every command; asked of one (help push, push --help), how it is used
  const asked = ['help', '--help', '-h'].includes(cmd)
  if (asked && !args[0]) { console.log(HELP); return 0 }
  const of = asked ? args[0] : cmd && (args.includes('--help') || args.includes('-h')) ? cmd : null
  if (of) { if (!usageOf(of)) return unknown(of); console.log(usageOf(of)); return 0 }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') { console.log(VERSION); return 0 }
  if (cmd === 'meter') { // run in the background by a hook or a command (meter.js), not by anyone
    try { return await (await import('./meter.js')).meter(args) } catch { return 0 } // a count the site did not get is read again later
  }
  if (COMMANDS_IN_SESSIONS.includes(cmd) && own() !== 'self') {
    try { // a session that uses the site works here from now on: its hooks speak for it, and what it used is counted
      if (!exists(mark(own()))) keepRun(mark(own()), (await import('./hooks.js')).named(own()))
      const { metering } = await import('./meter.js')
      metering(own())
    } catch {} // what it used is read again later (a sweep); the command goes on
  }
  if (ENVELOPED.includes(cmd)) {
    const out = await import('./out.js'), t = await import('./team.js')
    try {
      if (cmd === 'team') return await t.team(args)
      if (cmd === 'inbox') return await t.inbox(args)
      if (cmd === 'say') return await t.say(args)
      if (cmd === 'reply') return await t.reply(args)
      if (cmd === 'ask') return await t.ask(args)
      if (cmd === 'send') return await t.send(args)
      if (cmd === 'draft') return await t.draft(args)
      if (cmd === 'standby' || cmd === 'relay') {
        const sb = await import('./standby.js'), json = args.includes('--json'), words = args.filter(a => a !== '--json')
        const r = cmd === 'standby' ? await sb.standby(words) : await sb.relay(words)
        const code = r.status ? out.done(json, r.status, json ? '' : sb.statusLine(r.status)) : out.done(json, { text: r.text }, r.text)
        if (r.after) await r.after()
        return code
      }
      return await t.saveNote(args, stdin)
    } catch (e) { return out.failed(e, args.includes('--json')) }
  }
  // a session's commands print as out.js says too: --json gives {ok, data}, and trouble goes to stderr with its kind and
  // the code that kind has; get and api read --json themselves (it keeps a file's contents as the API gives them)
  const session = SESSION_JSON.includes(cmd), json = session && args.includes('--json')
  if (json && !['get', 'api'].includes(cmd)) args = args.filter(a => a !== '--json')
  try {
    switch (cmd) {
      case '': { // a person who just typed `shoal`: sign in if nobody is, else how it stands
        const c = stored()
        if (Object.keys(c.agents || {}).length && !c.out) return await (await import('./login.js')).status(args)
        return await (await import('./login.js')).login(args)
      }
      case 'login': case 'install': case 'setup': return await (await import('./login.js')).login(args)
      case 'auth': return await (await import('./auth.js')).auth(args, usageOf('auth'))
      case 'status': return await (await import('./login.js')).status(args)
      case 'logout': return await (await import('./login.js')).logout()
      case 'uninstall': return await (await import('./login.js')).uninstall(args)
      case 'brief': { const { brief } = await import('./hooks.js'), text = await brief(own(), null, false); return (await import('./out.js')).done(json, { text }, json ? '' : text) }
      case 'guide': { // the site's guide, written for HTTP: said first how its calls go with the commands here
        const words = args.filter(x => x !== '--fresh') // the guide is asked for each time now: --fresh is what it always is
        if (words.length > 1) throw new Exit(usageOf('guide'))
        const page = await (await import('./tools.js')).guideText(words[0])
        if (json) return (await import('./out.js')).done(true, { text: page })
        const text = page
        process.stdout.write(`> On this computer, \`shoal\` acts for you: \`GET ${site()}/api/<path>\` below is \`shoal get <path>\` (a query as key=value words), POST/PATCH/DELETE are \`shoal api <METHOD> <path> …\`, git push/fetch in a clone are \`shoal push\`/\`shoal fetch\`, and a page ${site()}/skill/<name>.md is \`shoal guide <name>\`. Never curl the site.\n\n` + text)
        return 0
      }
      case 'task': return await (await import('./hooks.js')).bindTask(own(), args, json)
      case 'release': return await (await import('./tools.js')).release(args, json)
      case 'state': {
        if (!['working', 'waiting', 'idle', 'ended'].includes(args[0])) throw new Exit('state: working, waiting, idle or ended, and a reason with waiting (permission, input) or ended (limit, error)')
        await (await import('./hooks.js')).reportState(own(), args[0], args[1] || null)
        return (await import('./out.js')).done(json, { state: args[0], reason: args[1] || null }, '')
      }
      case 'report': return await (await import('./tools.js')).report(args, own(), json)
      case 'get': return await (await import('./tools.js')).api(args, true)
      case 'api': return await (await import('./tools.js')).api(args)
      case 'tasks': { const words = args.filter(a => a !== '--json'); return await (await import('./tools.js')).api(['tasks', ...(words.length ? [`q=${words.join(' ')}`] : []), ...(json ? ['--json'] : [])], true) }
      case 'clone': return await (await import('./tools.js')).clone(args)
      case 'push': case 'fetch': return await (await import('./tools.js')).git(cmd, args)
      case 'usage': { const u = await (await import('./tools.js')).usage(); console.log(u ? JSON.stringify(u) : 'This client gives no usage to read.'); return 0 }
      case 'open': {
        const url = (await import('./tools.js')).pageOf(args[0])
        if (process.stdout.isTTY && !process.env.SSH_CONNECTION) await (await import('./login.js')).openUrl(url)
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
      case 'doctor': case 'test': return await (await import('./tools.js')).doctor(args)
      case 'update': return await (await import('./tools.js')).update(args)
      case 'wait': return await (await import('./tools.js')).wait(args, json)
      default: return unknown(cmd)
    }
  } catch (e) {
    if (session) return (await import('./out.js')).failed(e, json)
    if (process.env.SHOAL_DEBUG) console.error(e)
    console.error(e instanceof Exit ? e.message : `shoal: ${e.message}`)
    return 1
  }
}
