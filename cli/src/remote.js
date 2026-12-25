import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { which } from './clients.js'
import { DIR, gone, pref, readJson, setPref } from './home.js'
import { sessionRef, computer, folderIssue, inventory, readOnlyProject, routeFile, sshArgs } from './inventory.js'
import { deviceKey, entry } from './devices.js'
import { directTo, learn, offer, ownKey, reach } from './direct.js'
import { claudeAgents, heldElsewhere, idleSharedWriter, sessionPath } from './project.js'
import { dial, nonce } from './relay.js'
import { sha256 } from './sessions.js'
import { fit, plain } from './term.js'
import { preferred, t, useLang } from './lang.js'
import { dim, lagoon } from './ui.js'

const folder = join(DIR, 'terminal')
const socket = hash => join(folder, hash.slice(0, 24) + '.sock')
const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x)
const error = status => Object.assign(new Error('Remote session unavailable'), { status })
const validSize = x => Number.isInteger(x) && x >= 1 && x <= 2000

export const resumeError = { busy: 25, missing: 26, archived: 27, inaccessible: 28, wrongDevice: 29, relayBusy: 30, shut: 31, full: 32 }

export const sessionAccess = () => pref('sessionAccess') === 'full' ? 'full' : 'read-only'

export function configureSessionAccess(args) {
  if (args.length > 1 || (args.length && !['read-only', 'full'].includes(args[0])))
    throw new Error('shoal sessions --access [read-only|full]')
  if (args.length) setPref('sessionAccess', args[0])
  console.log(sessionAccess())
  return 0
}

export function nativeCommand(rows, request, grant, busy = heldElsewhere, agents = claudeAgents, sharedIdle = idleSharedWriter) {
  const { ref } = request
  const project = request.mode === 'project-read-only'
  const mode = project ? 'read-only' : request.mode ?? 'read-only'
  const full = mode === 'full', write = mode === 'workspace-write'
  const allowed = mode === 'preview' || mode === 'view' || mode === 'read-only' || (write && (grant === true || grant === 'full')) || (full && grant === 'full')
  if (!allowed) throw error(21)
  if (!hash(ref)) throw error(20)
  const found = rows.filter(r => sessionRef(r) === ref)
  const s = found[0]
  if (found.length !== 1) throw error(20)
  const dialog = action => ({
    cwd: dirname(process.execPath), bin: process.execPath,
    args: [fileURLToPath(new URL('./session-dialog.js', import.meta.url)), s.log || '', s.title || '', action, s.kind, s.key],
  })
  if (mode === 'preview' || mode === 'view') return dialog(mode)
  if (s.archived) throw error(resumeError.archived)
  const issue = folderIssue(s.cwd)
  if (project && !issue) throw error(20)
  const cwd = issue === 'missing' && project ? readOnlyProject(s) : s.cwd
  if (issue && (!cwd || cwd === s.cwd)) throw error(resumeError[issue])
  if (busy(s)) {
    if (mode === 'read-only' && s.kind === 'codex') return dialog('view')
    if (!full || s.kind !== 'codex') throw error(resumeError.busy)
    if (!sharedIdle(s)) return { ...dialog('chat'), cwd: s.cwd }
  }
  if (s.kind === 'claude-code') {
    if (full) {
      const live = agents()?.find(a => a.kind === 'background' && a.sessionId === s.key && /^[a-z0-9][a-z0-9_-]*$/i.test(a.id || ''))
      if (live) return { cwd: s.cwd, bin: 'claude', args: ['attach', live.id] }
    }
    const options = full || write ? ['--permission-mode', full ? 'bypassPermissions' : 'manual']
      : ['--permission-mode', 'plan', '--tools', 'Read,Glob,Grep', '--strict-mcp-config']
    return { cwd: s.cwd, bin: 'claude', args: ['--resume', s.key, ...options] }
  }
  return { cwd, bin: 'codex', args: ['resume', ...(full ? [] : ['--no-daemon']), '--sandbox', full ? 'danger-full-access' : mode, '--ask-for-approval', write ? 'on-request' : 'never', '-C', cwd, s.key] }
}

async function within(promise, ms) {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(error(22)), ms) })]) }
  finally { clearTimeout(timer) }
}

function stream(input, output, end) {
  const reader = createInterface({ input, crlfDelay: Infinity })
  const lines = reader[Symbol.asyncIterator]()
  input.on('error', () => reader.close())
  output.on('error', () => reader.close())
  return {
    name: 'SSH',
    async read() {
      const { done, value } = await lines.next()
      if (done || value.length > 65536) throw error(24)
      return JSON.parse(value)
    },
    send: msg => new Promise((resolve, reject) => {
      output.write(JSON.stringify(msg) + '\n', e => e ? reject(e) : resolve())
    }),
    close() { reader.close(); input.pause(); end?.() },
  }
}

function ssh(host, action, id) {
  const args = Array.isArray(host) ? host : sshArgs(host, action) // an alias of its person's, or what direct.js found
  if (id && hash(id) && action === 'reverse') args[args.length - 1] += ' ' + id
  const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'ignore'] })
  child.on('error', () => child.stdout.destroy())
  return stream(child.stdout, child.stdin, () => { child.stdin.end(); child.kill() })
}

async function backChannel(device) {
  const client = connect(socket(sha256(device)))
  try { await within(once(client, 'connect'), 2000) } catch (e) { client.destroy(); throw e }
  return stream(client, client, () => client.destroy())
}

export async function reconnectAfterPreview(open, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; ; attempt++) {
    try { return await open() } catch (e) {
      if (attempt >= 12 || !['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e
      await pause(250)
    }
  }
}

/** The first way in that answers: every SSH one is tried at once, and the site's as well once none has for a moment, or
 * as soon as all have failed. What answers after the first is let go. */
export function chooseTransport(probes, relay, head = 1000) {
  return new Promise((resolve, reject) => {
    let left = probes.length, begun = false, over = false, why
    const run = async f => {
      try {
        const got = await f()
        if (over) return drop(got)
        over = true
        clearTimeout(timer)
        resolve(got)
      } catch (e) { if (!why || e.status === resumeError.wrongDevice) why = e } finally { left-- }
      if (over) return
      if (!left && begun) reject(why)
      else if (!left) site()
    }
    const site = () => { clearTimeout(timer); if (!begun && !over) { begun = true; left++; run(relay) } }
    const timer = setTimeout(site, head)
    if (!left) return site()
    for (const f of probes) run(f)
  })
}
const drop = got => { if (got?.wire) got.wire.send({}).catch(() => {}).finally(() => got.wire.close()) }

/** A way in that answered, as the computer that was asked for: its own id says so, or, from one that gives none, its name. */
async function probe(create, ms, device) {
  const wire = await create()
  if (!wire) throw error(22)
  try {
    const hello = await within(wire.read(), ms)
    if (!hello?.error && !hash(hello?.challenge)) throw error(22)
    if (!hello.error && (device.key && hello.key ? hello.key !== device.key : hello.device !== device.name)) throw error(resumeError.wrongDevice)
    return { wire, hello }
  } catch (e) { wire.close(); throw e }
}

export async function pump(wire, run) {
  let timer, last = Date.now(), stopped = false, pending = 0
  // a wire keeps the order it is given: nothing waits here for what was said before it to arrive
  const send = msg => {
    if (stopped || pending >= 512) return Promise.reject(error(24))
    pending++
    return wire.send(msg).finally(() => { pending-- })
  }
  async function read() {
    for (;;) {
      const msg = await wire.read()
      last = Date.now()
      if (msg.type !== 'ping') return msg
    }
  }
  try {
    const watchdog = new Promise((_, reject) => {
      timer = setInterval(() => {
        if (Date.now() - last > 25000) reject(error(24))
        else if (!pending) send({ type: 'ping' }).catch(reject)
      }, 6000)
    })
    return await Promise.race([run(send, read), watchdog])
  } finally { stopped = true; clearInterval(timer) }
}

// what a computer that may only look is shown: the conversation, in a reader of ours that takes no line. A client's own
// read-only mode would still run what is typed after a `!`.
const LOOKS = ['read-only', 'project-read-only', 'preview']

/** A connection's leave to go on: `signal` is aborted once this computer's person lets the others in no more, or less far
 * than when it began. Looked at rather than told: they may say so in another process. */
export function leave(grant) {
  const over = new AbortController(), far = g => g === 'full' ? 2 : g ? 1 : g === false ? 0 : -1
  const timer = setInterval(() => { if (far(entry()?.grant) < far(grant)) over.abort() }, 1000)
  return { signal: over.signal, end: () => { clearInterval(timer); over.abort() } }
}

export async function host(wire, grant, shut) {
  const challenge = nonce()
  await wire.send({ challenge, device: computer(), key: deviceKey() })
  let req = await within(wire.read(), 16000)
  if (req?.challenge === challenge && req.ssh) {
    // the way without the site, for next time or at once (direct.js): only where its person let the others in
    const { SELF } = await import('./standby.js')
    await wire.send({ ssh: entry() ? await offer(req.ssh, SELF()).catch(() => null) : null })
    req = await within(wire.read(), 16000)
  }
  if (req?.challenge === challenge && req.device === computer() && req.find) return (await import('./recall.js')).answerFind(wire, req.find)
  if (req?.challenge === challenge && req.device === computer() && req.job) return (await import('./dispatch.js')).take(wire, grant, req.job, shut)
  if (req?.challenge !== challenge || req.device !== computer() || !validSize(req.rows) || !validSize(req.cols)) return
  let plan
  try {
    if (grant === 'full' && sessionAccess() !== 'full') grant = false
    plan = nativeCommand(inventory([]), LOOKS.includes(req.mode ?? 'read-only') ? { ...req, mode: 'preview' } : req, grant)
  }
  catch (e) { return wire.send({ error: e.status || 20 }) }
  const client = plan.bin === process.execPath ? process.execPath : which(plan.bin, { absolutePathOnly: true }), python = which('python3', { absolutePathOnly: true })
  if (!client || !python) return wire.send({ error: 23 })
  const file = fileURLToPath(new URL('./session-pty.py', import.meta.url))
  const env = { ...process.env, TERM: 'xterm-256color' }
  for (const name of ['CODEX_THREAD_ID', 'CODEX_SHELL', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'SHOAL_SITE', 'SHOAL_HOME']) delete env[name]
  const child = spawn(python, ['-I', file, String(req.rows), String(req.cols), client, ...plan.args],
    { cwd: plan.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const done = once(child, 'close').then(([status]) => status, () => 1)
  child.stdin.on('error', () => {})
  try {
    await pump(wire, async (send, read) => {
      async function output() {
        const ahead = new Set() // a few on their way at once: the network's delay is not paid for every screenful
        for await (const bytes of child.stdout) {
          for (let n = 0; n < bytes.length; n += 24000) {
            const sent = send({ type: 'out', data: bytes.subarray(n, n + 24000).toString('base64') }).finally(() => ahead.delete(sent))
            sent.catch(() => {})
            ahead.add(sent)
            if (ahead.size >= 8) await Promise.race(ahead)
          }
        }
        const status = await done
        await send({ type: 'end', status: LOOKS.includes(req.mode ?? 'read-only') && status === 42 ? 42 : status === 0 ? 0 : 23 })
      }
      async function input() {
        while (!child.stdin.destroyed) {
          const msg = await read()
          if (msg.type === 'close') return
          let data
          if (msg.type === 'in' && typeof msg.data === 'string' && msg.data.length <= 32000) data = { type: 'in', data: msg.data }
          else if (msg.type === 'resize' && validSize(msg.rows) && validSize(msg.cols)) data = { type: 'resize', rows: msg.rows, cols: msg.cols }
          else throw error(24)
          if (!child.stdin.write(JSON.stringify(data) + '\n')) await once(child.stdin, 'drain')
        }
      }
      // said, so that the other side does not wait to find out
      const shutting = new Promise((resolve, reject) => {
        const tell = () => send({ type: 'end', status: resumeError.shut }).then(resolve, reject)
        if (shut?.aborted) tell()
        else shut?.addEventListener('abort', tell, { once: true })
      })
      return Promise.race([output(), input(), shutting])
    })
  } finally {
    child.stdin.end()
    await within(done, 3500).catch(() => child.kill())
  }
}

/** Over a connection the site carries: where that computer's SSH answers, asked and kept; and through there at once, if
 * it is news and it does. Null: go on as it is. */
async function straight(wire, hello, device) {
  const pub = ownKey()
  if (!pub) return null
  await wire.send({ challenge: hello.challenge, ssh: pub })
  const { ssh: said } = await within(wire.read(), 8000)
  if (!learn(device.key, said)) return null
  return probe(() => byKey(device), 5000, device).catch(() => null)
}
const byKey = async device => { const args = await reach(device.key); return args && ssh(args) }

/** A connection to another computer, by the first way that answers: {wire, hello}. `device`: {name, key, pub}, the last
 * two where the site knows it. */
export async function connectTo(device, afterPreview = false) {
  const alias = readJson(routeFile(device.name))?.host
  const reverse = () => backChannel(device.name)
  const probes = [() => probe(afterPreview ? () => reconnectAfterPreview(reverse) : reverse, 3000, device)]
  if (alias) probes.push(() => probe(() => ssh(alias, 'host'), 8500, device))
  if (directTo(device.key)) probes.push(() => probe(() => byKey(device), 6000, device))
  let wire, hello
  try {
    ({ wire, hello } = await chooseTransport(probes, async () => {
      if (!device.key || !device.pub) throw error(22)
      return probe(() => dial(device), 12000, device)
    }))
    if (wire.name === 'Shoal' && !hello.error) {
      const better = await straight(wire, hello, device)
      if (better) { drop({ wire }); ({ wire, hello } = better) }
    }
  } catch (e) { wire?.close(); throw e }
  return { wire, hello }
}

/** What stands on the screen while the other computer is reached: that it goes on, for how long, and how to stop it.
 * What is typed meanwhile is for nobody, and is not echoed. */
function reaching(name) {
  const { stdin, stdout } = process, from = Date.now(), still = pref('motion') === false || !!process.env.NO_COLOR
  const draw = () => {
    const s = Math.floor((Date.now() - from) / 1000), mark = still ? '◌' : '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[Math.floor((Date.now() - from) / 100) % 10]
    stdout.write('\r\x1b[2K' + fit(`${lagoon(mark)} ${t('Reaching {device}', { device: plain(name) })}${dim((s ? ` ${s}s` : '') + ' · ' + t('Esc stops'))}`, (stdout.columns || 80) - 1))
  }
  // left at once, whatever is still being tried
  const stop = bytes => { if ([3, 27, 29].includes(bytes[0]) && bytes.length === 1) { end(); process.exit(0) } }
  const end = () => { clearInterval(timer); stdin.off('data', stop); stdin.pause(); stdin.setRawMode(false); stdout.write('\r\x1b[2K\x1b[?25h') }
  stdin.setRawMode(true); stdin.on('data', stop); stdin.resume()
  stdout.write('\r\n\x1b[?25l'); draw()
  const timer = setInterval(draw, still ? 1000 : 100)
  return end
}

/** Opens a session of another computer in this terminal. Resolves to 0, 42 (its reader wants to write in it), or why not. */
async function enter(device, ref, mode = sessionAccess(), afterPreview = false) {
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY || !hash(ref) || !['workspace-write', 'read-only', 'project-read-only', 'full', 'preview'].includes(mode)) return 20
  if (mode === 'full' && sessionAccess() !== 'full') return 21
  useLang(preferred())
  const reached = reaching(device.name)
  let wire, hello
  try { ({ wire, hello } = await connectTo(device, afterPreview).finally(reached)) } catch (e) { return e.status === resumeError.wrongDevice ? e.status : 22 }
  const size = () => ({ rows: stdout.rows || 24, cols: stdout.columns || 80 })
  let stop, resize, key
  try {
    if (hello.error) return hello.error === 20 ? resumeError.relayBusy : 20
    process.stdout.write(dim(`${plain(device.name)} · ${wire.name === 'Shoal' ? t('through the site') : wire.name} · ${t('Ctrl+] comes back here')}`) + '\r\n')
    await wire.send({ device: hello.device, ref, mode, challenge: hello.challenge, ...size() })
    stdin.setRawMode(true)
    return await pump(wire, async (send, read) => {
      const closed = new Promise((resolve, reject) => {
        stop = () => { send({ type: 'close' }).then(() => resolve(0), reject) }
        resize = () => { send({ type: 'resize', ...size() }).catch(reject) }
        key = bytes => {
          if (bytes.includes(29)) return stop()
          for (let n = 0; n < bytes.length; n += 24000)
            send({ type: 'in', data: bytes.subarray(n, n + 24000).toString('base64') }).catch(reject)
        }
        process.once('SIGTERM', stop).once('SIGHUP', stop)
        stdout.on('resize', resize)
        stdin.on('data', key).once('end', stop).resume() // it was paused as the wait for this ended
      })
      async function screen() {
        for (;;) {
          const msg = await read()
          if (msg.error) return [20, 21, 23, ...Object.values(resumeError)].includes(msg.error) ? msg.error : 24
          if (msg.type === 'end') return LOOKS.includes(mode) && msg.status === 42 ? 42 : [0, resumeError.shut].includes(msg.status) ? msg.status : 23
          if (msg.type !== 'out' || typeof msg.data !== 'string') return 24
          if (!stdout.write(Buffer.from(msg.data, 'base64'))) await once(stdout, 'drain')
        }
      }
      return Promise.race([screen(), closed])
    })
  } catch { return 24 }
  finally {
    wire.close()
    if (key) {
      process.off('SIGTERM', stop).off('SIGHUP', stop)
      stdin.off('data', key).off('end', stop).pause()
      stdout.off('resize', resize)
      stdin.setRawMode(false)
      stdout.write('\x1b[0m\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l')
    }
  }
}

async function reverse(id) {
  if (!hash(id) || !process.env.SSH_CONNECTION) return 1
  const path = socket(id)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  process.umask(0o077)
  gone(path)
  const server = createServer()
  server.listen(path)
  await once(server, 'listening')
  process.stdout.write('{"listening":true}\n')
  await new Promise(resolve => {
    process.stdin.on('end', resolve).resume()
    server.once('connection', client => {
      server.close()
      client.on('error', resolve).on('close', resolve)
      process.stdout.on('error', resolve)
      client.pipe(process.stdout, { end: false })
      process.stdin.pipe(client)
      process.stdout.write('{"connected":true}\n')
    })
  })
  server.close()
  process.stdin.pause()
  return 0
}

async function link(alias, grant) {
  for (;;) {
    const wire = ssh(alias, 'reverse', sha256(computer()))
    try {
      if (!(await within(wire.read(), 12000)).listening) return 22
      console.error('Shoal SSH reverse link ready')
      if (!(await wire.read()).connected) return 22
      await host(wire, grant).catch(() => {})
    } finally { wire.close() }
  }
}

export async function devices([action, name, ...args]) {
  if (['host', 'link'].includes(action)) process.env.PATH = sessionPath()
  const grant = args.includes('--allow-full-access') ? 'full' : args.includes('--allow-write')
  if (action === 'host' && process.env.SSH_CONNECTION && !process.stdin.isTTY) {
    const wire = stream(process.stdin, process.stdout)
    // by the key another computer of theirs got from here, only as far as they let it; over SSH of their own, as they are
    const direct = name === '--direct', allowed = direct ? entry() : { grant: sessionAccess() === 'full' ? 'full' : true }
    const until = direct && allowed ? leave(allowed.grant) : null
    try { if (allowed) await host(wire, allowed.grant, until?.signal) } finally { until?.end(); wire.close() }
    return 0
  }
  if (action === 'reverse') return reverse(name)
  if (action === 'link') return link(name, grant)
  if (action === 'connect') {
    const of = flag => args[args.indexOf(flag) + 1], known = args.includes('--key') && /^[a-f0-9]{32}$/.test(of('--key'))
    try { return await enter({ name, ...(known ? { key: of('--key'), pub: hash(of('--pub')) ? of('--pub') : null } : {}) }, args[0], args[1], args.includes('--after-preview')) } catch { return 22 }
  }
  throw new Error('shoal devices on|off|allow|deny|run|status, or sync|watch|link <ssh-host>')
}
