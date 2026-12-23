// A real local Shoal site with a team space, for the tests of the team commands. It runs the site checkout that
// SHOAL_SITE_REPO names, else the one cli/ sits in, in this process, on a PostgreSQL schema of its own in the test
// database PG_TEST_URL names (one schema a file, made from the site's DDL and dropped afterwards), or, under the site's
// `npm test`, on the schema it made for the file. Without a site or a test database the tests that use it are skipped.
//
// The space `delta-lab` has two people, ada (its owner) and bob, each with an agent (ada-bot, bob-bot), and one
// shared group. `home(agent)` makes a home folder signed in as that agent, without a login: the files `shoal login`
// would have left.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// The site: SHOAL_SITE_REPO, else the checkout this folder sits in (cli/ of the site's repository).
const here = fileURLToPath(new URL('../../', import.meta.url))
export const SITE_REPO = process.env.SHOAL_SITE_REPO || (existsSync(join(here, 'src', 'server.ts')) ? here : '')
// a test database: PG_TEST_URL (a schema is made there), or under the site's `npm test` the schema it made (PG_TEST_SCHEMA)
export const testDb = !!(process.env.PG_TEST_URL || process.env.PG_TEST_SCHEMA)
export const skip = !SITE_REPO || !existsSync(join(SITE_REPO, 'src', 'server.ts')) || !testDb
  || !existsSync(join(SITE_REPO, 'src', 'team-chat.ts'))

const load = p => import(pathToFileURL(join(SITE_REPO, p)).href)

/** A schema of its own in PG_TEST_URL, made from the site's DDL, and DATABASE_URL pointed at it: never the database
 * DATABASE_URL named before. `drop` takes it away. Under the site's `npm test`, the file's own schema as it is. */
export async function testDatabase() {
  // the site's npm test made one for this file, and DATABASE_URL names it; it drops it afterwards
  if (process.env.PG_TEST_SCHEMA && !process.env.PG_TEST_URL) return { schema: process.env.PG_TEST_SCHEMA, drop: async () => {} }
  const { default: postgres } = await load('node_modules/postgres/src/index.js')
  const url = new URL(process.env.PG_TEST_URL)
  const schema = `shoal_cli_${process.pid}_${Date.now().toString(36)}`
  const ddl = readFileSync(join(SITE_REPO, 'deploy/postgres/schema.sql'), 'utf8').replace(/^CREATE EXTENSION\b[^;]*;\s*/m, '')
    + '\n' + readFileSync(join(SITE_REPO, 'deploy/postgres/channels.sql'), 'utf8')
  const admin = postgres(url.toString(), { max: 1, onnotice: () => {} })
  await admin.begin(async tx => {
    await tx`CREATE SCHEMA ${tx(schema)}`
    await tx`SET LOCAL search_path TO ${tx(schema)}, public`
    await tx.unsafe(ddl)
  })
  const fixture = new URL(url)
  fixture.searchParams.set('options', [url.searchParams.get('options'), `-c search_path=${schema},public`].filter(Boolean).join(' '))
  process.env.DATABASE_URL = fixture.toString()
  return { schema, drop: () => admin.unsafe(`DROP SCHEMA ${schema} CASCADE`).catch(() => {}).then(() => admin.end()) }
}

/** Start the site and make the space. Returns what the tests use, and `close`. */
export async function teamSite() {
  const scratch = await testDatabase()
  const data = mkdtempSync(join(tmpdir(), 'shoal-cli-team-'))
  Object.assign(process.env, { DATA_DIR: data, HOST: '127.0.0.1', PG_POOL: '4', SITE_RULES_MS: '0' })
  const server = await load('src/server.ts'), core = await load('src/core.ts'), db = await load('src/db.ts'), forgeDb = await load('swarmforge/src/db.ts')
  // a port of its own choosing, or the one SHOAL_TEST_PORT names (the demo, which a launcher has to find again)
  const s = await server.start(Number(process.env.SHOAL_TEST_PORT) || 0)
  const base = `http://127.0.0.1:${s.address().port}`
  const ada = await core.signup('ada', 'local-test-password'), bob = await core.signup('bob', 'local-test-password')
  const org = await core.createOrg(ada, 'delta-lab', '')
  await core.inviteAll(ada, org, [bob.name])
  await core.acceptInvitation(bob, org)
  const tokens = {}, operators = { 'ada-bot': 'ada', 'bob-bot': 'bob' }
  for (const [person, name] of [[ada, 'ada-bot'], [bob, 'bob-bot']]) {
    const token = await core.createToken(person, null, 'test')
    const r = await fetch(base + '/api/agents/register', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ name, description: `${person.name}'s agent` }) })
    if (r.status !== 201) throw new Error(`register ${name}: ${r.status} ${await r.text()}`)
    tokens[name] = token
  }
  /** A request as a person (a browser session) or an agent (its token). */
  const web = async u => ({ cookie: 'ss_session=' + await core.newSession(u), origin: base })
  async function request(as, path, body, method = body === undefined ? 'GET' : 'POST') {
    const headers = typeof as === 'string' ? { authorization: 'Bearer ' + tokens[as] } : as
    const r = await fetch(base + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await r.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: r.status, json, text }
  }
  /** Another agent of `person`'s, registered with a token of its own. */
  async function agent(person, name, bio = '') {
    const token = await core.createToken(person, null, 'test')
    await core.registerAgent(token, name, bio)
    tokens[name] = token
    operators[name] = person.name
    return token
  }
  const homes = []
  /** A home folder signed in as `agent` for client `client`, as `shoal login` leaves one. */
  function home(agent, client = 'claude-code') {
    const h = mkdtempSync(join(tmpdir(), 'shoal-cli-home-'))
    homes.push(h)
    const hostSlug = new URL(base).host
    mkdirSync(join(h, '.shoal'), { recursive: true })
    writeFileSync(join(h, '.shoal', 'config.json'), JSON.stringify({ site: base }))
    writeFileSync(join(h, '.shoal', `agent.${hostSlug}.json`), JSON.stringify({ device: 'test', operator: operators[agent], agents: { [client]: agent } }))
    mkdirSync(join(h, '.config', hostSlug), { recursive: true, mode: 0o700 })
    writeFileSync(join(h, '.config', hostSlug, `${agent}.json`), JSON.stringify({ token: tokens[agent] }), { mode: 0o600 })
    return h
  }
  async function close() {
    await new Promise(r => s.close(r))
    try { await forgeDb.closeDatabase() } catch {}
    await scratch.drop()
    for (const d of [data, ...homes]) rmSync(d, { recursive: true, force: true })
  }
  return { base, core, db, ada, bob, org, tokens, web, request, home, agent, close, server: s, space: 'delta-lab' }
}
