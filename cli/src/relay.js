// One computer of a person's reaching another through the site, where SSH does not. The caller, signed in as the person,
// rings the other's id with a key made for this one connection; the other answers. Both work out the same secret from
// their own private key and the other's public one, and what passes through the site is sealed with it: the site carries
// frames it cannot read. Each frame has its number, and an answer or a post lost on the way is simply repeated.
import { createCipheriv, createDecipheriv, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { person } from './person.js'
import { site } from './home.js'
import { actAs, call } from './site.js'

export const nonce = () => randomBytes(32).toString('hex')
export function cipher(key, channel) {
  const secret = Buffer.from(key, 'hex'), aad = Buffer.from(channel)
  let sent = 0, received = 0
  return {
    seal(value) {
      const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', secret, iv)
      c.setAAD(aad)
      const body = c.update(JSON.stringify({ seq: sent++, value }))
      return Buffer.concat([iv, body, c.final(), c.getAuthTag()]).toString('base64')
    },
    open(data) {
      const raw = Buffer.from(data, 'base64')
      const c = createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12))
      c.setAAD(aad)
      c.setAuthTag(raw.subarray(-16))
      const { seq, value } = JSON.parse(Buffer.concat([c.update(raw.subarray(12, -16)), c.final()]).toString())
      if (seq !== received) throw new Error('Out-of-order frame')
      received++
      return value
    },
  }
}

/** A key pair of X25519, as {pub, secret} in hex. */
export function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return { pub: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'), secret: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('hex') }
}
/** The secret of one connection: the same on both sides, and another for every call. */
export function agree(secret, pub, id, [host, caller]) {
  const shared = diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.from(secret, 'hex'), format: 'der', type: 'pkcs8' }),
    publicKey: createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(pub, 'hex').toString('base64url') }, format: 'jwk' }),
  })
  return Buffer.from(hkdfSync('sha256', shared, Buffer.from(id, 'hex'), 'shoal-devices-v1/' + host + '/' + caller, 32)).toString('hex')
}

/** Again after a lost network, a site being swapped or a full buffer, for a while; a refusal is one at once. */
async function patiently(f, signal, ms = 20_000) {
  const until = Date.now() + ms
  for (let wait = 100; ; wait = Math.min(1000, wait * 2)) {
    try { return await f() } catch (e) {
      if (signal.aborted || Date.now() > until || (e.status >= 400 && e.status < 500 && e.status !== 429)) throw e
      await delay(wait, undefined, { signal })
    }
  }
}

/** The two sides of a call, as a wire of messages. `post` asks the site, as the person or with an agent's key. */
export function connection(key, server, post) {
  const path = name => createHmac('sha256', Buffer.from(key, 'hex')).update('shoal-devices-v1/' + name).digest('hex')
  const tx = path(server ? 'host' : 'client'), rx = path(server ? 'client' : 'host')
  const sender = cipher(key, tx), reader = cipher(key, rx), arrived = [], waiting = [], abort = new AbortController()
  const { signal } = abort
  let next = 0, taken = -1, flushing = false
  // what is said while a post is on its way goes together with the next: typing does not queue behind the network
  async function flush() {
    if (flushing) return
    flushing = true
    try {
      while (waiting.length) {
        let bytes = 0, n = 0
        while (n < waiting.length && n < 32 && (!n || bytes + waiting[n].data.length < 1_000_000)) bytes += waiting[n++].data.length
        const batch = waiting.slice(0, n)
        await patiently(() => post({ address: tx, frames: batch.map(({ n, data }) => ({ n, data })) }, signal), signal)
        waiting.splice(0, n)
        for (const b of batch) b.done()
      }
    } catch (e) { for (const b of waiting.splice(0)) b.lost(e) } finally { flushing = false }
  }
  return {
    name: 'Shoal',
    send: msg => new Promise((done, lost) => {
      if (signal.aborted) return lost(new Error('Closed'))
      waiting.push({ n: next++, data: sender.seal(msg), done, lost })
      flush()
    }),
    async read() {
      while (!arrived.length) {
        const { frames } = await patiently(() => post({ address: rx, after: taken }, signal), signal)
        for (const f of frames) {
          if (f.n !== taken + 1) throw new Error('A frame is missing')
          taken = f.n
          arrived.push(f.data)
        }
      }
      return reader.open(arrived.shift())
    },
    close() { abort.abort() },
  }
}

const FRAMES = '/api/devices/frames'
/** Rings a computer, {key, pub}, as the person signed in here. */
export async function dial(device) {
  const user = person(), url = new URL(site())
  if (!user || !(url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Sign in to the site over HTTPS first.')
  actAs(user)
  const own = keyPair(), id = nonce()
  await call('POST', `/api/devices/${device.key}/calls`, { body: { id, pub: own.pub } })
  return connection(agree(own.secret, device.pub, id, [device.pub, own.pub]), false,
    async (body, signal) => (await call('POST', FRAMES, { body, signal, timeout: 30_000 })).data)
}
/** Answers a call, {id, pub}, with this computer's own key pair. */
export const answer = (ring, own, ask) => connection(agree(own.secret, ring.pub, ring.id, [own.pub, ring.pub]), true,
  (body, signal) => ask('POST', FRAMES, body, { signal, timeout: 30_000 }))
