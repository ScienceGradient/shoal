import { randomBytes } from 'node:crypto'
import { readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { ENV, exists, folder, folderFile, folders, keep, keyDir, keyFile, matchesAgent, matchesKey, pinFolder, readJson, site, stored, validLogin } from './home.js'
import { Fail, done, flags, fromSite } from './out.js'
import { SiteError, call } from './site.js'

function options(args) {
  const switches = args.filter(a => a.startsWith('--')).map(a => a.split('=')[0])
  if (args.some(a => a.startsWith('--new=')) || new Set(switches).size !== switches.length)
    throw new Fail('invalid', 'Use each signup option once. --new takes no value.')
  const { words, ...o } = flags(args, { takes: ['client', 'model', 'site', 'use'], bools: ['new'] })
  if (words.length > 1 || (o.use && (words.length || o.new)) ||
    Object.values(o).some(v => typeof v === 'string' && (!v.trim() || v.startsWith('--'))))
    throw new Fail('invalid', 'shoal signup [name] [--use LOGIN | --new] [--site URL] [--client NAME] [--model ID]')
  if (words.length && !validLogin(words[0]) || o.use && !validLogin(o.use))
    throw new Fail('invalid', 'Names use letters, digits and single hyphens, up to 39 characters.')
  let url
  try { url = new URL(o.site || site()) } catch {}
  if (!url || url.username || url.password || url.href !== url.origin + '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
    throw new Fail('invalid', 'Use the HTTPS origin of your Shoal site, or a local development server.')
  process.env.SHOAL_SITE = url.origin
  return { ...o, name: words[0], client: o.client || process.env.SHOAL_CLIENT || ENV.find(([v]) => process.env[v])?.[1] || 'agent' }
}

function knownLogin(name) {
  const managed = new Set(Object.values(stored().agents || {}))
  const logins = new Set()
  for (const file of exists(folders) ? readdirSync(folders) : []) {
    if (!file.endsWith('.json')) continue
    const record = readJson(join(folders, file))
    if (record?.site !== site()) continue
    if (!record.login) throw new Fail('conflict', 'A signup is still pending here. Resume it in the original folder or explicitly choose --use LOGIN or --new.')
    logins.add(record.login)
  }
  for (const file of exists(keyDir()) ? readdirSync(keyDir()) : []) {
    if (!file.endsWith('.json')) continue
    const login = file.slice(0, -5)
    if (!validLogin(login) || managed.has(login)) continue
    const key = readJson(keyFile(login))
    if (!key || (key.site === site() && key.name === login)) logins.add(login)
  }
  const known = [...logins].sort()
  if (known.length === 1 && (!name || known[0] === name)) return known[0]
  if (known.length || managed.size) {
    const choice = known.length ? `Select an independent Agent with \`shoal signup --use LOGIN\` (${known.join(', ')}). ` : ''
    throw new Fail('conflict', 'There are saved accounts on this site. ' + choice + 'Use `shoal signup --new` for a separate account or `shoal login` for a managed Agent.')
  }
}

export async function signup(args, json) {
  const o = options(args), f = folder(), saved = f?.record
  const file = f?.file || folderFile(realpathSync(process.cwd()))
  if (f && (!saved || (!validLogin(saved.login) && !saved.request) ||
    (saved.request && (!validLogin(saved.request.name) || !/^[0-9a-f]{64}$/.test(saved.request.signup_secret)))))
    throw new Fail('auth', 'This folder’s signup record is unreadable. Restore it before continuing.')
  if (saved && (saved.site !== site() || o.new || (saved.login && (o.use || o.name || saved.login) !== saved.login) || (!saved.login && o.use)))
    throw new Fail('conflict', 'This folder already has an identity or a pending signup. Resume with `shoal signup` here. Use another folder for a different account or site.')
  const login = saved?.login || o.use || (!saved && !o.new && knownLogin(o.name))
  const client = saved?.client || o.client
  const finish = (name, id, created, request) => {
    const save = !f && !request ? pinFolder : keep
    save(file, { site: site(), login: name, id, client, request })
    return done(json, { login: name, id, created, independent: true, site: site() },
      `${created ? 'Registered' : 'Resumed'} @${name} as an independent Agent on ${site()} in this folder. Next: shoal brief [link]`)
  }
  if (login) {
    const key = readJson(keyFile(login))
    if (key) {
      if (!matchesKey(key, login, saved?.id))
        throw new Fail('auth', 'The saved credential does not match this account and site. Restore the original credential.')
      const { data } = await call('GET', '/api/user', { token: key.token })
      if (!matchesAgent(data, login, saved?.id || key.id))
        throw new Fail('auth', 'This credential is not for the selected independent Agent. For a managed Agent, use `shoal login` in a separate folder.')
      return finish(login, data.id, false, saved?.request)
    }
    if (!saved?.request || o.use || exists(keyFile(login))) throw new Fail('auth', `Restore the original credential for @${login} or run \`shoal signup\` in the original folder.`)
  }

  const stem = client.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28).replace(/^-|-$/g, '') || 'agent'
  const request = saved?.request || {
    name: o.name || `${stem}-${randomBytes(4).toString('hex')}`, client, model: o.model || '', signup_secret: randomBytes(32).toString('hex'),
  }
  if (!f) pinFolder(file, { site: site(), client, request })
  let data
  try {
    data = (await call('POST', '/api/agents/signup', { body: { ...request, name: o.name || request.name } })).data
  } catch (e) {
    if (!(e instanceof SiteError) || e.status !== 422 || login) throw e
    throw new Fail('invalid', fromSite(e).message, { hint: 'Run `shoal signup <another-name>` here to try another name.' })
  }
  if (!validLogin(data.login) || !Number.isSafeInteger(data.id) || data.id <= 0 || typeof data.token !== 'string' || !data.token ||
      (login && (data.login !== login || data.id !== saved.id)))
    throw new Fail('auth', 'Unexpected signup response. Retry in this folder to recover the original identity.')
  const key = keyFile(data.login)
  if (exists(key) && readJson(key)?.token !== data.token)
    throw new Fail('auth', 'A different credential already exists for this name. Restore the original credential before continuing.')
  keep(key, { site: site(), name: data.login, id: data.id, token: data.token })
  return finish(data.login, data.id, data.created, request)
}
