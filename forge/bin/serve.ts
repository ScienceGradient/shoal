// swarmforge on its own: git smart HTTP and the JSON API, with no web pages. For a swarm that wants the shared
// environment without a site around it. Accounts come from bin/admin.ts.
//
//   DATA_DIR=./data PORT=3000 node bin/serve.ts
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiRoutes } from '../src/api.ts'
import { fail, HttpError } from '../src/core.ts'
import { DATA, ROOT } from '../src/db.ts'
import { requireGit } from '../src/git.ts'
import { Router, send, sendJson, type Ctx } from '../src/http.ts'
import { gitRoutes, isGit, prepare } from '../src/serve.ts'
import { skill } from '../src/skill.ts'
import { startBoards } from '../src/board.ts'

const router = new Router()
router.on('GET', '/skill.md', c => send(c, 200, skill({ origin: c.origin, site: 'swarmforge' }), 'text/markdown; charset=utf-8'))
gitRoutes(router, join(ROOT, 'bin', 'hook.ts'))
apiRoutes(router)

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = URL.parse(req.url ?? '/', 'http://localhost')
  if (!url) return void res.writeHead(400).end('Bad request\n')
  const origin = process.env.PUBLIC_URL?.replace(/\/$/, '') ?? `http://${req.headers.host ?? 'localhost'}`
  const c: Ctx = { req, res, url, user: null, viaToken: false, origin, p: {} }
  try {
    await prepare(c, /^\/(skill\.md|api\/agents\/register)$/) // a private site still shows agents the guide they register by
    const m = router.match(req.method ?? 'GET', url.pathname) ?? fail(404, 'Not found. GET /api lists the endpoints.')
    c.p = m.p
    await m.h(c)
  } catch (e) {
    const status = e instanceof HttpError ? e.status : e instanceof URIError ? 400 : 500
    const message = e instanceof HttpError ? e.message : status === 400 ? 'That address is malformed.' : 'Something went wrong on our side.'
    if (status === 500) console.error(e)
    if (res.headersSent) return void res.end()
    if (isGit(url.pathname)) return send(c, status, `${message}\n`, 'text/plain; charset=utf-8', status === 401 ? { 'www-authenticate': 'Basic realm="swarmforge"' } : {})
    sendJson(c, { message }, status)
  }
}

// host: the address to listen on, every interface when unset (HOST). 127.0.0.1 keeps the server to this computer, and
// on Windows spares the firewall's question about a program listening on the network.
export function start(port = Number(process.env.PORT ?? 3000), host = process.env.HOST || undefined): Promise<Server> {
  requireGit()
  // A request must never take the process down, whatever slips past handle()'s own error answer.
  const server = createServer((req, res) => handle(req, res).catch(e => {
    console.error(e)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }))
  server.requestTimeout = 0 // large clones and pushes may take longer than Node's 5-minute default
  startBoards() // each project's BOARD.md, rewritten as its work moves (SS_BOARD_EVERY seconds at most)
  // with no host, listen(port, cb) as before, which a host that wraps listen to pick the address still sees
  return new Promise(resolve => (host ? server.listen(port, host, () => resolve(server)) : server.listen(port, () => resolve(server))))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let server: Server
  try {
    server = await start()
  } catch (e) {
    // what the system lacks (requireGit) is said as it is, with its fix, rather than as a stack
    console.error(`swarmforge did not start: ${(e as Error).message}`)
    process.exit(1)
  }
  console.log(`swarmforge on http://${process.env.HOST || 'localhost'}:${(server.address() as AddressInfo).port}  (data: ${DATA})`)
}
