import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { keep } from './home.js'
import { LIVE_TIMEOUT, computer, heartbeat, lastRequest, observeInventory, receive, routeFile, snapshot, sshArgs } from './inventory.js'
import { sessionPath } from './project.js'

const invalid = () => new Error('Invalid session index update')

export function changes(before, after) {
  const positions = new Map(), insert = [], kept = new Set()
  before.forEach((row, i) => {
    const key = JSON.stringify(row)
    if (!positions.has(key)) positions.set(key, [])
    positions.get(key).push(i)
  })
  let last = -1
  after.forEach((row, i) => {
    const position = positions.get(JSON.stringify(row))?.shift()
    if (position > last) {
      kept.add(position)
      last = position
    } else insert.push([i, row])
  })
  const remove = before.flatMap((_, i) => kept.has(i) ? [] : [i])
  return remove.length || insert.length ? { remove, insert } : null
}

export function applyChanges(rows, { remove, insert }) {
  if (!Array.isArray(remove) || !Array.isArray(insert)) throw invalid()
  const dropped = new Set(remove)
  if (dropped.size !== remove.length || remove.some(i => !Number.isInteger(i) || i < 0 || i >= rows.length)) throw invalid()
  const kept = rows.filter((_, i) => !dropped.has(i)), next = []
  let n = 0
  for (const [i, row] of insert) {
    if (!Number.isInteger(i) || i < next.length || i - next.length > kept.length - n) throw invalid()
    while (next.length < i) next.push(kept[n++])
    next.push(row)
  }
  return next.concat(kept.slice(n))
}

function exchangeLive(source, input, output, connected) {
  const reader = createInterface({ input, crlfDelay: Infinity })
  const device = computer()
  return new Promise((resolve, reject) => {
    let peer, sent, local, timer, ended = false
    let heard = Date.now(), written = 0, request = lastRequest(), refresh = false
    function finish(error) {
      if (ended) return
      ended = true
      clearInterval(timer)
      reader.close()
      input.pause()
      if (error) reject(error)
      else resolve()
    }
    function send(frame) {
      output.write(JSON.stringify(frame) + '\n')
      written = Date.now()
    }
    function tick() {
      try {
        const now = Date.now()
        if (now - heard >= (peer ? LIVE_TIMEOUT : 45000)) return finish(new Error('Session index connection timed out'))
        if (output.writableNeedDrain) return
        const requested = lastRequest(), manual = requested !== request
        if (manual) {
          request = requested
          send({ type: 'refresh' })
        }
        const rows = source.read(now, refresh || manual)
        if (!sent || refresh || manual || local !== rows) {
          const next = snapshot(rows, device)
          if (sent && !refresh && !manual) {
            const update = changes(sent.rows, next.rows)
            if (update) send({ type: 'update', ...update })
          } else send({ type: 'snapshot', ...next })
          sent = next
          local = rows
          refresh = false
        }
        if (now - written >= 4000) send({ type: 'ping' })
      } catch (e) { finish(e) }
    }
    input.on('close', () => finish())
    input.on('error', finish)
    output.on('error', finish)
    reader.on('error', finish)
    reader.on('close', () => finish())
    reader.on('line', line => {
      if (ended) return
      try {
        if (line.length > 32 * 1024 * 1024) throw invalid()
        const frame = JSON.parse(line)
        if (frame.type === 'snapshot') {
          if (peer && frame.device !== peer.device) throw invalid()
          const initial = !peer
          peer = receive(frame, undefined, true)
          if (initial) connected?.(peer)
        } else if (!peer) throw invalid()
        else if (frame.type === 'update') {
          peer = receive({ device: peer.device, rows: applyChanges(peer.rows, frame) }, undefined, true)
        } else if (frame.type === 'refresh') refresh = true
        else if (frame.type === 'ping') {
          if (!heartbeat(peer)) peer = receive(peer, undefined, true)
        } else throw invalid()
        heard = Date.now()
      } catch (e) { finish(e) }
    })
    timer = setInterval(tick, 400)
    tick()
  })
}

export async function watchDevices([action, host, ...rest]) {
  const server = action === 'watch-peer'
  if (rest.length || (server ? host || !process.env.SSH_CONNECTION || process.stdin.isTTY : !host))
    throw new Error('shoal devices watch <ssh-host>')
  const args = server ? null : sshArgs(host, 'watch-peer')
  process.env.PATH = sessionPath()
  const source = observeInventory()
  try {
    if (server) {
      await exchangeLive(source, process.stdin, process.stdout)
      return 0
    }
    let delay = 1000
    for (;;) {
      const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'inherit'] })
      child.on('error', () => child.stdout.destroy())
      try {
        await exchangeLive(source, child.stdout, child.stdin, peer => {
          keep(routeFile(peer.device), { host })
          delay = 1000
          console.error('Watching', peer.device, peer.rows.length)
        })
      } catch {
        console.error('Session index connection failed. Check SSH and both CLI versions.')
      } finally {
        child.stdin.end()
        child.kill()
      }
      console.error('Retrying in', delay / 1000, 's')
      await sleep(delay)
      delay = Math.min(delay * 2, 8000)
    }
  } finally { source.close() }
}
