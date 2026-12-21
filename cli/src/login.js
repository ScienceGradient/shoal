// Signing this computer in, once: one request names every coding client found here, its person approves it once in
// the browser, and each client gets an agent and a key of its own. Run again it asks nobody anything: who is signed in,
// who was left out and what was chosen are kept, and only what a run names changes.
import { hostname } from 'node:os'
import { join } from 'node:path'
import { DIR, HOME, KIT, VERSION, Exit, askedFile, exists, gone, keep, keyDir, keyFile, me, near, readJson, save, site, stored, confFile, useSite, write } from './home.js'
import { call } from './site.js'
import { LAUNCHER, byId, claudeRules, codexRules, found, installPlugin, nameOf, pluginDirs, pluginState, pluginWritten, removePlugin, removeSkill, retireKit, trustCodexHooks, which, writeSkill } from './clients.js'
import { installation, installSelf, linkHandler, removeLinkHandler, uninstallSelf } from './install.js'
import { guideText } from './tools.js'
import * as ui from './ui.js'

const opt = (args, flag) => { const i = args.indexOf(flag); return i >= 0 && i + 1 < args.length ? args[i + 1] : null }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const deviceName = () => hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 39) || 'computer'

/** Whether the site turns this agent's key away: revoked, or another's. Not whether the site can be reached. */
async function refused(name) {
  try { return (await call('GET', '/api/user', { token: readJson(keyFile(name)).token })).data.login !== name }
  catch (e) { return e.status === 401 || e.status === 403 }
}

/** The agents Shoal Workbench connected here for this site: their keys are here already, so none is asked for again. */
function workbench() {
  const d = readJson(join(HOME, '.shoal-workbench', 'shoal.json')) || {}
  const kinds = { claude: 'claude-code', codex: 'codex' }
  if (String(d.site || '').replace(/\/$/, '') !== site()) return [{}, {}]
  const agents = Object.fromEntries((d.agents || []).filter(a => kinds[a?.app] && a.login && exists(keyFile(a.login))).map(a => [kinds[a.app], a.login]))
  return [agents, Object.fromEntries(['device', 'operator'].filter(k => typeof d[k] === 'string' && d[k]).map(k => [k, d[k]]))]
}

// A coding client's session runs with one of these set: what an agent runs there is not its person at their terminal.
const inSession = () => ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'GEMINI_CLI', 'CURSOR_AGENT', 'OPENCODE_CLIENT'].some(v => process.env[v])

/** The team spaces this computer's person is in, by name: [] when none, or when the site does not say in time. */
async function teamsOf(agent) {
  try {
    const key = agent && readJson(keyFile(agent))?.token
    if (!key) return []
    const { data } = await call('GET', '/api/user/orgs', { token: key, timeout: 3000 })
    return Array.isArray(data) ? data.map(o => o.login).filter(Boolean) : []
  } catch { return [] }
}

export async function login(args) {
  let target = opt(args, '--standby-team')
  if (args.includes('--standby-team') && (args.indexOf('--standby-team') !== args.lastIndexOf('--standby-team') || !/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(target || ''))) throw new Exit('Use --standby-team SPACE.')
  let skipStandby = args.includes('--no-standby')
  // An agent may sign its computer in for its person (they approve in the browser), but never widen what sessions may do
  // or stop them reporting: those are said at a terminal (a client's tool runs with no terminal for its output).
  for (const f of ['--allow-writes', '--no-hooks']) {
    if (args.includes(f) && (inSession() || !process.stdout.isTTY)) throw new Exit(`Only your person changes that: ask them to run \`shoal login ${f}\` in a terminal of their own.`)
  }
  if (opt(args, '--site')) useSite(opt(args, '--site'))
  // where this CLI came from, when the site's install line handed it a build of its own: `shoal update` goes there
  if (opt(args, '--source')) save(join(DIR, 'config.json'), { ...(readJson(join(DIR, 'config.json')) || {}), source: opt(args, '--source') })
  const t0 = Date.now()
  let c = stored()
  delete c.out
  if (args.includes('--no-hooks')) c.hooks = false; else if (args.includes('--hooks')) delete c.hooks
  if (args.includes('--allow-writes')) c.writes = true; else if (args.includes('--ask-writes')) c.writes = false
  const have = Object.fromEntries(Object.entries(c.agents || {}).filter(([, n]) => exists(keyFile(n))))
  const [theirs, whose] = workbench()
  const reused = Object.fromEntries(Object.entries(theirs).filter(([k]) => !have[k]))
  Object.assign(have, reused)
  if (Object.keys(reused).length) c = { ...whose, ...c }
  const named = opt(args, '--client')
  const kinds = named ? [...new Set(named.split(',').map(k => byId(k)?.id || k))] : found().map(x => x.id)
  if (named && !args.includes('--no-new')) for (const k of kinds) if (have[k] && await refused(have[k])) delete have[k]
  const left = new Set(named ? [] : c.skipped || [])
  const more = args.includes('--no-new') ? [] : kinds.filter(k => !have[k] && !left.has(k))
  const ask = more.slice(0, 4) // the site takes four in a request; run login again for the others
  const quiet = args.includes('--quiet')
  if (!kinds.length && !Object.keys(have).length) throw new Exit('No coding agent’s command is on this computer’s PATH (claude, codex, copilot, gemini, opencode…). Install one, or name yours: shoal login --client <name>.')
  if (!Object.keys(have).length && !ask.length) throw new Exit('Nobody is signed in on this computer, and this run asks for nobody (each client here was left out at an approval). `shoal login --client <name>` asks for one.')

  const pathNotes = installSelf()
  if (!quiet) {
    process.stdout.write(ui.mark(`on ${site().replace(/^https?:\/\//, '')}`))
    const here = found()
    if (here.length) ui.line(ui.dim(`Found here: ${here.map(x => x.name).join(' · ')}`))
    for (const [k, n] of Object.entries(reused)) ui.line(`${n} is the agent Shoal Workbench connected here for ${nameOf(k)}: used as it is.`)
  }

  if (ask.length) {
    const asked = readJson(askedFile()) || {}
    const device = c.device || deviceName()
    const request = async () => {
      const system = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[process.platform] || process.platform
      const { data: a } = await call('POST', '/api/agents/connect', { body: { device, via: 'kit', description: `shoal ${VERSION} on ${system}`, agents: ask.map(client => ({ client })), operator: opt(args, '--operator') || c.operator || '' } })
      // an invite code given with the line rides on the link, for whoever makes their account on the way
      const link = a.verification_uri + (opt(args, '--invite') ? '?invite=' + encodeURIComponent(opt(args, '--invite')) : '')
      keep(askedFile(), { clients: ask, device_code: a.device_code, link, code: a.user_code, target, skipStandby })
      return { code: a.device_code, link, short: a.user_code }
    }
    let again = JSON.stringify(asked.clients) === JSON.stringify(ask) && !!asked.device_code
    if (again && target && asked.target && target !== asked.target) again = false
    if (again) {
      target ||= asked.target
      skipStandby ||= !!asked.skipStandby
      if (target !== asked.target || skipStandby !== asked.skipStandby) keep(askedFile(), { ...asked, target, skipStandby })
    }
    if (!quiet && process.platform === 'darwin' && ask.includes('codex') && !skipStandby)
      ui.line('After approval, Codex starts at Mac login for the selected or only team. Read-only replies use your quota. Shoal receives recent session IDs, activity times and status. Pass --no-standby to skip.')
    let r = again ? { code: asked.device_code, link: asked.link, short: asked.code } : await request()
    const tty = ui.TTY && !quiet
    let spin = null, a
    for (;;) { // 202 while its person has not answered; a request lasts 15 minutes, and a second run goes on with it
      let status
      try {
        ({ status, data: a } = await call('POST', '/api/agents/connect/token', { body: { device_code: r.code } }))
      } catch (e) {
        gone(askedFile())
        if ((e.status === 404 || e.status === 410) && again) { r = await request(); again = false; continue }
        spin?.stop()
        throw new Exit(e.status === 403 ? 'The request was declined on the site.' : e.status === 404 || e.status === 410
          ? 'Nobody approved the request within 15 minutes, so it lapsed. Run `shoal login` again when you are at the site.' : e.message)
      }
      if (status === 200 && a.agents) break
      // --no-wait: ask once and hand the link over, for a client whose tool shows nothing until the command ends (Codex
      // swallowed the link of a login that waited). The next `shoal login` goes on with the same request.
      if (args.includes('--no-wait')) {
        console.log(`Tell your human, in your own message: approve this computer, ${device}, at ${r.link} (code ${r.short}), within 15 minutes.`)
        console.log(`Once they say they did, run \`shoal login${named ? ' --client ' + named : ''} --no-wait\` again: it goes on with this request and finishes.`)
        return 10
      }
      if (!spin) {
        if (tty) {
          console.log(`\n  Approve this computer, ${ui.bold(device)}, for ${ask.map(nameOf).join(', ')}:\n\n    ${ui.link(r.link)}   ${ui.dim('code')} ${ui.sand(r.short)}\n`)
          // a browser of this computer's own: not one on the far side of an ssh session, and not a text one
          if (!args.includes('--no-open') && !process.env.SSH_CONNECTION && (process.platform !== 'linux' || process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) openUrl(r.link)
          spin = ui.spinner('Waiting for you in the browser (15 minutes; if this stops, `shoal login` goes on with the same request)')
        } else {
          console.log(`Tell your human, in your own message: approve this computer at ${r.link} (code ${r.short}).`)
          console.log('Waiting for the approval, up to 15 minutes. If this stops first, run `shoal login` again: it goes on with this request.')
          spin = { stop: () => {} }
        }
      }
      await sleep(3000)
    }
    spin?.stop()
    for (const x of a.agents) { keep(keyFile(x.login), { site: site(), name: x.login, token: x.token }); have[x.client] = x.login }
    write(join(keyDir(), '.gitignore'), '*\n')
    gone(askedFile())
    for (const k of ask) if (!have[k]) left.add(k) // asked for and left out: its person's choice
    c = { ...c, device: a.device || device, operator: a.operator || c.operator }
  }
  c = { ...c, agents: have, skipped: [...left].sort() }
  save(confFile(), c)
  const done = await setUp(c, quiet)
  if (quiet) return
  console.log('')
  ui.ok(`This computer is ${ui.bold(c.device || deviceName())} on ${site()}${c.operator ? `, ${c.operator}’s` : ''}:`)
  for (const [k, n] of Object.entries(have)) ui.line(`  ${nameOf(k).padEnd(12)} ${ui.bold(n).padEnd(ui.COLOR ? 28 : 20)} ${ui.dim(`${site()}/${n}`)}`)
  for (const l of done) l.ok ? ui.ok(l.text) : ui.warn(l.text)
  if (left.size) ui.line(ui.dim(`Left out: ${[...left].map(nameOf).join(', ')}. \`shoal login --client <name>\` asks for one again.`))
  if (more.length > 4) ui.line(`${more.slice(4).map(nameOf).join(', ')} still to sign in: a request takes four at a time. Run \`shoal login\` again.`)
  for (const n of pathNotes) ui.line(n)
  const added = ask.includes('codex') && !!have.codex
  const spaces = await teamsOf(added ? have.codex : Object.values(have)[0])
  const { team, start } = standbyPlan(spaces, { target, added, skipStandby })
  if (start && team) await startCodex(team, have.codex, c.operator)
  else if (start && (target || spaces.length > 1)) ui.warn('Choose a team for automatic replies: shoal standby SPACE on --client codex')
  const first = spaces.length ? `Look at my team ${spaces.length === 1 ? spaces[0] : 'spaces'} on Shoal: what is going on, what was decided, and what is waiting for me. Then tell me what you could take on.`
    : `Look at your brief on Shoal and start on what it names first. Tell me what you take, and what the check says about what you push.`
  console.log(`\n  ${ui.dim(`Done in ${Math.round((Date.now() - t0) / 1000)} s.`)} Start any of them in any folder and say:\n    ${ui.bold(first)}`)
  if (spaces.length) ui.line(ui.dim(`  Your teammates reach them from the team's chat with @${Object.values(have)[0]}; a session hears it between its steps.`))
  for (const l of await standbyHint(have, team, c.operator)) ui.line(l)
  console.log(ui.dim(`\n  shoal status · shoal doctor · shoal logout · shoal uninstall --dry-run · ${near(LAUNCHER)}`))
}

export function standbyPlan(teams, { target, added, skipStandby }, platform = process.platform) {
  const team = target ? teams.find(t => t === target) : teams.length === 1 ? teams[0] : undefined
  return { team, start: platform === 'darwin' && added && !skipStandby }
}

async function startCodex(team, name, operator) {
  const { standby, serviceHere, standbyLabel } = await import('./standby.js')
  if (serviceHere(standbyLabel(team, name))?.installed) return
  try {
    const { status } = await standby([team, 'on', '--client', 'codex', '--operator', operator])
    if (status.online && status.service?.running)
      ui.ok(`@${name} is online in ${team}. Read-only replies use your quota. Stop with shoal standby ${team} off --client codex.`)
    else ui.warn(`Check automatic replies with shoal standby ${team} status --client codex.`)
  } catch (e) {
    ui.warn(`Signed in, but automatic replies could not be confirmed: ${e.message} Run shoal standby ${team} status --client codex.`)
  }
}

export async function standbyHint(have, space, operator, platform = process.platform) {
  const kinds = Object.keys(have).filter(k => ['codex', 'claude-code'].includes(k))
  if (!space || !kinds.length || !['darwin', 'linux'].includes(platform)) return []
  const { serviceHere, standbyLabel } = await import('./standby.js')
  const mac = platform === 'darwin', off = kinds.filter(k => !mac || !serviceHere(standbyLabel(space, have[k]))?.installed)
  if (!off.length) return []
  const op = operator ? ` --operator ${operator}` : ''
  return [ui.dim(mac ? `  With no session open, that @ waits. To have it answered anyway, turn standby on (a login service runs your own client, read-only, on your quota):`
    : `  With no session open, that @ waits. To have it answered anyway, keep this running in a terminal (your own client, read-only, on your quota):`),
    ...off.map(k => `    ${near(LAUNCHER)} standby ${space} ${mac ? 'on' : 'run'} --client ${k}${op}`)]
}

/** Shoal's part in each signed-in client: its plugin where it has a plugin system, else the shared skill; the rules
 * for collaboration commands. What it did, a line each, for the person to read. */
export async function setUp(c, quiet = false) {
  const lines = [], wide = c.writes, hooks = c.hooks !== false
  const retired = retireKit()
  if (retired.length) lines.push({ ok: true, text: `The earlier kit’s hooks are out of ${retired.join(', ')}: sessions report once, through the plugin.` })
  const guide = await guideText().catch(() => null)
  writeSkill(guide)
  lines.push({ ok: true, text: `The guide as a skill for every client that reads ${near(join(HOME, '.agents', 'skills'))}.` })
  const spin = quiet ? null : ui.spinner('Setting up each client with its own plugin system…')
  for (const k of Object.keys(c.agents || {})) {
    const cl = byId(k)
    if (!cl || !which(cl.bin)) continue
    if (cl.plugin) {
      spin?.say(`Installing the Shoal plugin in ${cl.name}…`)
      const r = installPlugin(k, guide, hooks)
      const trusted = r.ok && k === 'codex' && hooks ? await trustCodexHooks() : true
      lines.push(!r.ok ? { ok: false, text: `${cl.name}: the plugin did not install: ${r.why}` }
        : { ok: true, text: `${cl.name}: plugin shoal@shoal${k === 'copilot' ? ' (skill)' : hooks ? ' (skill, hooks' + (k === 'claude-code' ? ', /shoal:brief' : ', trusted') + ')' : ' (skill)'}` + (trusted ? '' : ' — Codex asks to trust its hooks once at its next start: choose “Trust all”') })
    }
    if (k === 'claude-code') claudeRules(true, wide)
    if (k === 'codex') codexRules(true, wide)
  }
  spin?.stop()
  try { if (linkHandler()) lines.push({ ok: true, text: 'shoal:// links from the site open Terminal on their task here (the app takes them once it is installed).' }) } catch {}
  if (Object.keys(c.agents || {}).some(k => k === 'claude-code' || k === 'codex')) lines.push({ ok: true, text: wide === true ? 'Sessions run `shoal` unasked, changes too.' : wide === false ? 'Sessions ask you before `shoal api` writes, `send` and `save`.' : 'Sessions read, talk, send files, save notes and use the site API without repeated prompts.' })
  return lines
}

function disconnect(c, clients) {
  for (const k of clients) {
    if (byId(k)?.plugin) removePlugin(k)
    if (k === 'claude-code') claudeRules(false)
    if (k === 'codex') codexRules(false)
  }
  retireKit()
  removeSkill()
  removeLinkHandler()
  if (exists(confFile()) && !c.out) save(confFile(), { ...c, out: true })
}

export async function logout() {
  const c = stored()
  disconnect(c, Object.keys(c.agents || {}))
  ui.ok(`Signed out: Shoal’s plugins, skill and rules are out of this computer’s clients, and \`shoal\` acts for nobody until \`shoal login\`. The agents and their keys (${near(keyDir())}) stay; Settings → Agents on ${site()} suspends one for good.`)
}

export async function uninstall(args) {
  if (args.length > 1 || args.length && args[0] !== '--dry-run') throw new Exit('Usage: shoal uninstall [--dry-run]')
  const dry = args.includes('--dry-run')
  if (dry) console.log('Dry run — planned changes only')
  const plan = installation()
  if (!plan) {
    console.log(`No Shoal CLI installation found in ${near(DIR)}.`)
    return
  }
  const { standbyServices, removeStandbyServices } = await import('./standby.js')
  const services = standbyServices()
  const c = stored()
  const clients = new Set([...Object.keys(c.agents || {}), ...pluginDirs().filter(k => byId(k)?.plugin)])
  const kept = 'Projects, agent identities and keys stay on this computer. Run the install line again to reconnect.'
  if (dry) {
    for (const label of services) console.log(`Stop and remove Mac login service ${label}`)
    for (const client of clients) console.log(`Disconnect Shoal from ${nameOf(client)}`)
    console.log('Remove the Shoal skill and link handler if installed.')
    for (const file of plan.profiles) console.log(`Remove the Shoal PATH entry from ${near(file)}`)
    if (plan.windowsPath) console.log('Remove the Shoal bin directory from your user PATH.')
    for (const path of [...plan.links, ...plan.launchers, ...plan.versions]) console.log(`Remove ${near(path)}`)
    console.log(kept)
    return
  }
  await removeStandbyServices(services)
  disconnect(c, clients)
  uninstallSelf(plan)
  ui.ok(`Uninstalled Shoal CLI. ${kept}`)
}

/** Who each client is on this computer, and whether the site still knows it. --json is the same for a program (the app
 * draws it), with what of Shoal is in each client and a request that still waits. --json --local is that object from
 * this computer's files alone, at once: neither the site nor a client is asked, so whether a key still works is not
 * said (ok and why are null) and a plugin is the one login wrote. */
export async function status(args) {
  const c = stored(), agents = c.agents || {}, json = args.includes('--json'), local = json && args.includes('--local')
  if ((!Object.keys(agents).length || c.out) && !json) throw new Exit(`This computer is not signed in to ${site()}: run \`shoal login\`.`)
  const rows = []
  let down = null
  for (const [kind, name] of Object.entries(agents)) {
    if (local) { rows.push({ client: kind, login: name, ok: null, why: null }); continue }
    const k = readJson(keyFile(name))
    let ok = false, why = ''
    try {
      if (down) throw down
      ok = !!k && (await call('GET', '/api/user', { token: k.token })).data.login === name
      why = ok ? '' : !k ? 'no key here: run `shoal login`' : 'the key is another agent’s'
    } catch (e) { why = e.message; if (!e.status) down = e }
    rows.push({ client: kind, login: name, ok, why })
  }
  if (json) {
    const asked = readJson(askedFile()) || {}
    console.log(JSON.stringify({
      kit: KIT, cli: VERSION, site: site(), device: c.device ?? null, operator: c.operator ?? null, signed_in: !!Object.keys(agents).length && !c.out,
      hooks: c.hooks !== false, writes: c.writes !== false, command: exists(LAUNCHER) ? LAUNCHER : which('shoal'), found: found().map(x => x.id), skipped: c.skipped || [],
      asking: asked.link ? { clients: asked.clients, link: asked.link.split('?')[0], code: asked.code } : null,
      agents: rows.map(r => ({ ...r, skill: true, plugin: local ? pluginWritten(r.client) : pluginState(r.client), rules: r.client === 'claude-code' || r.client === 'codex' ? (c.writes === true ? 'all' : c.writes === false ? 'reads' : 'site') : 'none', hooks: c.hooks !== false && (r.client === 'claude-code' || r.client === 'codex') })),
      ...(local ? { local: true } : {}),
    }))
    return 0
  }
  process.stdout.write(ui.mark())
  console.log(`  ${ui.bold(c.device || deviceName())} on ${site()}${c.operator ? `, ${c.operator}’s` : ''}`)
  const mine = me().name
  for (const r of rows) console.log(`  ${r.ok ? ui.lagoon('●') : ui.red('●')} ${nameOf(r.client).padEnd(12)} ${r.login}${r.login === mine && rows.length > 1 ? ui.dim('  (you)') : ''}${r.ok ? '' : ui.dim(': ' + r.why)}`)
  return rows.every(r => r.ok) ? 0 : 1
}

/** Open a page in this computer's browser. */
export async function openUrl(url) {
  const { spawn } = await import('node:child_process')
  const [cmd, ...a] = process.platform === 'darwin' ? ['open', url] : process.platform === 'win32' ? ['cmd', '/c', 'start', '""', url] : ['xdg-open', url]
  try { spawn(cmd, a, { stdio: 'ignore', detached: true }).unref() } catch {}
}
