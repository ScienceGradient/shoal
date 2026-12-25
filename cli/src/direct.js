// SSH between two computers of one person, set up without them: over a connection the site already carries (relay.js),
// the caller hands its own public key and the other says where its SSH answers. From then on the caller goes straight
// there, faster, whenever the two can reach each other, and through the site when they cannot.
//
// The key opens nothing but Shoal: its line in authorized_keys forbids everything (`restrict`) and runs one command,
// `shoal devices host --direct`, whoever holds it. The other's host keys come over the sealed connection, so an address
// that now belongs to somebody else's computer is refused. It needs SSH to be on there (Remote Login on a Mac), which
// nothing here turns on.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { connect, isIP } from 'node:net'
import { networkInterfaces, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { DIR, HOME, WINDOWS, keep, readJson, site, slug, write } from './home.js'
import { sha256 } from './sessions.js'

const folder = join(DIR, 'terminal', 'direct')
const PUBLIC = /^ssh-ed25519 [A-Za-z0-9+/]{60,80}={0,2}$/, HOSTKEY = /^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/]{60,1000}={0,2}$/
// the file itself, where a person keeps it elsewhere behind a link
const authorized = () => { const f = join(HOME, '.ssh', 'authorized_keys'); try { return realpathSync(f) } catch { return f } }
const mark = () => 'shoal-devices:' + slug()
// PORT:FOLDER of host keys, where SSH is not the system's own: the tests run one of their own
const sshd = () => { const [port, dir] = (process.env.SHOAL_SSHD || '').split(/:(.*)/); return port ? { port: Number(port), dir, local: true } : { port: 22, dir: '/etc/ssh', local: false } }

const answers = (host, port, ms) => new Promise(r => {
  const c = connect({ host, port })
  const end = ok => { clearTimeout(timer); c.destroy(); r(ok) }
  const timer = setTimeout(() => end(false), ms)
  c.once('data', d => end(String(d).startsWith('SSH-'))).once('error', () => end(false)).once('close', () => end(false))
})

// ---- the computer that is entered ------------------------------------------------------------------------------------
const without = (text, gone) => text.split('\n').filter(l => !gone(l)).join('\n')
const ours = line => line.endsWith(' ' + mark())
/** Lets a caller's key run `shoal devices host --direct` here, and says where SSH answers; null where it does not. */
export async function offer(pub, self) {
  const { port, dir, local } = sshd()
  if (WINDOWS || typeof pub !== 'string' || !PUBLIC.test(pub) || !(await answers('127.0.0.1', port, 1000))) return null
  let keys = []
  try { keys = readdirSync(dir).filter(f => /^ssh_host_\w+_key\.pub$/.test(f)).map(f => readFileSync(join(dir, f), 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')).filter(k => HOSTKEY.test(k)) } catch {}
  if (!keys.length) return null
  const env = { PATH: process.env.PATH, SHOAL_SITE: site() }
  for (const k of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'SHOAL_HOME']) if (process.env[k]) env[k] = process.env[k]
  if (HOME !== userInfo().homedir) env.HOME = HOME
  const words = ['/usr/bin/env', ...Object.entries(env).map(([k, v]) => k + '=' + v), ...self, 'devices', 'host', '--direct']
  if (words.some(w => /['"\\\r\n]/.test(w))) return null // nothing that a shell or this file would read another way
  const line = `restrict,command="${words.map(w => `'${w}'`).join(' ')}" ${pub} ${mark()}`
  const file = authorized(), text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (!text.split('\n').includes(line)) {
    mkdirSync(join(HOME, '.ssh'), { recursive: true, mode: 0o700 })
    const rest = without(text, l => ours(l) && l.includes(pub))
    write(file, rest + (rest && !rest.endsWith('\n') ? '\n' : '') + line + '\n', 0o600)
  }
  const addrs = Object.values(networkInterfaces()).flat().filter(a => a && !a.internal && a.family === 'IPv4' && !a.address.startsWith('169.254.')).map(a => a.address)
  return { user: userInfo().username, port, keys, addrs: [...(local ? ['127.0.0.1'] : []), ...addrs, ...(/\.local$/i.test(hostname()) ? [hostname()] : [])].slice(0, 8) }
}
/** Takes out of authorized_keys every line this put there for the site. */
export function withdraw() {
  const file = authorized()
  if (!existsSync(file)) return
  const text = readFileSync(file, 'utf8')
  if (text.split('\n').some(ours)) write(file, without(text, ours), 0o600)
}

// ---- the computer that enters ----------------------------------------------------------------------------------------
/** This computer's own SSH key for its person's others, made when first asked for; null where it cannot be. */
export function ownKey() {
  const file = join(folder, 'id_ed25519')
  if (!existsSync(file + '.pub')) {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    if (spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'shoal', '-f', file], { stdio: 'ignore' }).status !== 0) return null
  }
  const pub = readFileSync(file + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ')
  return PUBLIC.test(pub) ? pub : null
}
const routeOf = key => join(folder, sha256(key).slice(0, 32) + '.json'), hostsOf = key => join(folder, sha256(key).slice(0, 32) + '.hosts')
const alias = key => 'shoal-' + sha256(key).slice(0, 32)
export const directTo = key => (key ? readJson(routeOf(key)) : null)
/** Keeps where a computer said it answers. Resolves to whether that is news. */
export function learn(key, said) {
  if (!said || typeof said.user !== 'string' || !/^[A-Za-z0-9_][\w.-]{0,63}$/.test(said.user) || !Number.isInteger(said.port) || said.port < 1 || said.port > 65535
    || !Array.isArray(said.keys) || !said.keys.length || said.keys.length > 8 || !said.keys.every(k => typeof k === 'string' && HOSTKEY.test(k))
    || !Array.isArray(said.addrs) || !said.addrs.every(a => typeof a === 'string' && (isIP(a) || /^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/.test(a)))) return false
  const { user, port, keys, addrs } = said, next = { user, port, keys, addrs: addrs.slice(0, 8) }
  if (JSON.stringify(directTo(key)) === JSON.stringify(next)) return false
  keep(routeOf(key), next)
  writeFileSync(hostsOf(key), keys.map(k => `${alias(key)} ${k}\n`).join(''), { mode: 0o600 })
  chmodSync(hostsOf(key), 0o600)
  return true
}
/** The arguments of ssh to the address of that computer that answers first; null when none does. */
export async function reach(key) {
  const to = directTo(key)
  if (!to?.addrs?.length) return null
  const host = await Promise.any(to.addrs.map(async a => { if (await answers(a, to.port, 1500)) return a; throw new Error('silent') })).catch(() => null)
  if (!host) return null
  const o = (k, v) => ['-o', k + '=' + v]
  return ['-F', 'none', '-T', '-i', join(folder, 'id_ed25519'), ...o('IdentitiesOnly', 'yes'), ...o('IdentityAgent', 'none'), ...o('BatchMode', 'yes'),
    ...o('PreferredAuthentications', 'publickey'), ...o('StrictHostKeyChecking', 'yes'), ...o('HostKeyAlias', alias(key)), ...o('CheckHostIP', 'no'),
    ...o('UserKnownHostsFile', `"${hostsOf(key)}"`), ...o('GlobalKnownHostsFile', '/dev/null'), ...o('ConnectTimeout', '3'),
    ...o('ServerAliveInterval', '10'), ...o('ServerAliveCountMax', '2'), '-p', String(to.port), `${to.user}@${host}`]
}
