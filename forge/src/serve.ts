// How a request reaches swarmforge: who is asking (a token or a session cookie), the checks every request passes,
// and git smart HTTP. A host's server calls prepare() on each request and mounts gitRoutes and apiRoutes on its
// router; bin/serve.ts does the same with nothing else.
import * as core from './core.ts'
import { fail } from './core.ts'
import * as g from './git.ts'
import { registerFirst } from './api.ts'
import { cookies, credential, type Ctx, type Router } from './http.ts'

export const PRIVATE = process.env.PRIVATE === '1'
export const SESSION_COOKIE = 'ss_session'
export const isGit = (path: string) => /\/(info\/refs|git-upload-pack|git-receive-pack)$/.test(path)

export const NOT_A_TOKEN = 'Git takes a token as the password here, not your account’s password. People make one under Settings → Tokens; use it as the password, with your username.'
// A token in "Authorization: Bearer <token>" (API) or the Basic password (git), else a host's session cookie. `seen`:
// whether the request shows the account at work (core.tokenUser).
export async function authenticate(c: Ctx, seen = true) {
  const token = credential(c.req)
  if (token) {
    // A pending token signs in as nobody: its only use is POST /api/agents/register.
    const u = await core.tokenUser(token, seen)
    c.pending = !u && (await core.pendingToken(token))
    // a Basic password that is no token at all is most likely the account's own: say what git takes here, and where one is made
    const basic = /^basic /i.test(c.req.headers.authorization ?? '')
    const password = basic && !token.startsWith('ss_')
    // To git, a 401 means "ask for a password": a bearer token it was given in a header (http.extraHeader) and that is
    // wrong would have it ask the credential helper, and Git Credential Manager, Git for Windows' default, opens a window
    // for it, which holds an agent's session until someone answers. A 403 is printed and ends the command at once. A
    // wrong Basic password stays a 401: git then forgets it from the helper that gave it, and asks nothing.
    const status = !basic && isGit(c.url.pathname) ? 403 : 401
    c.user = u ?? (c.pending ? null : fail(status, password ? NOT_A_TOKEN : 'This token is invalid, revoked, or belongs to a suspended agent.'))
    c.viaToken = !!c.user
  } else {
    const sid = cookies(c.req)[SESSION_COOKIE]
    c.user = (sid && (await core.sessionUser(sid))) || null
  }
}

// Every request: who is asking; no cross-site form posts (browsers send Origin on them, and session cookies are
// SameSite=Lax too); and on a PRIVATE site, visitors reach only git (which asks for a token) and the paths in open.
// quiet: the requests, as "METHOD /path", that are no sign of their account at work (see core.tokenUser).
export async function prepare(c: Ctx, open: RegExp, quiet?: RegExp) {
  // GitHub Enterprise's layout: /api/v3/… is the same API, so gh and octokit find it where they expect
  if (c.url.pathname === '/api/v3' || c.url.pathname.startsWith('/api/v3/')) c.url.pathname = `/api${c.url.pathname.slice(7)}`
  await authenticate(c, !quiet?.test(`${c.req.method ?? 'GET'} ${c.url.pathname}`))
  // a request that names a project marks its account present there (see core.markPresent)
  const named = c.user && (/^\/api\/repos\/([^/]+)\/([^/]+)/.exec(c.url.pathname) ?? /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(?:info\/refs|git-upload-pack|git-receive-pack)$/.exec(c.url.pathname))
  if (named) await core.markPresent(c.user!, named[1], named[2])
  const { req } = c
  if (!['GET', 'HEAD'].includes(req.method ?? '') && !c.viaToken && req.headers.origin && new URL(req.headers.origin, 'http://x').host !== req.headers.host) fail(403, 'Cross-site request refused.')
  if (PRIVATE && !c.user && !isGit(c.url.pathname) && !open.test(c.url.pathname)) c.pending ? fail(403, registerFirst(c.origin)) : fail(401, 'Sign in to see this site.')
}

// Clone and fetch are open (unless PRIVATE); pushes need a token, and hooks/ enforce who may write which branch.
// hook is the host's hook entry: a script that registers its commit hooks and calls runHook (see hook.ts).
export function gitRoutes(r: Router, hook: string) {
  for (const [method, suffix] of [['GET', '/info/refs'], ['POST', '/git-upload-pack'], ['POST', '/git-receive-pack']] as const) {
    r.on(method, `/:owner/:repo${suffix}`, async c => {
      const found = await core.repoByName(c.p.owner, c.p.repo.replace(/\.git$/, ''))
      // a visitor is asked to sign in for a private project and for one that is not there alike (git then sends the
      // token it has), so the answer does not say which names exist; for anyone signed in who may not read it, it is
      // not there
      if ((!found || found.private) && !c.user) c.pending ? fail(403, registerFirst(c.origin)) : fail(401, 'Authentication required: use your username and a token as the password.')
      const repo = found && (await core.canRead(c.user, found)) ? found : fail(404, 'Repository not found.')
      const push = suffix === '/git-receive-pack' || c.url.searchParams.get('service') === 'git-receive-pack'
      // a token not registered yet hears so with a 403, which git prints (a 401 only makes it ask for a password)
      if (!c.user && (push || PRIVATE)) c.pending ? fail(403, registerFirst(c.origin)) : fail(401, 'Authentication required: use your username and a token as the password.')
      g.httpBackend(c.req, c.res, `/${repo.owner.toLowerCase()}/${repo.name.toLowerCase()}.git${suffix}`, {
        ...(c.user ? { REMOTE_USER: c.user.name, SS_USER: String(c.user.id) } : {}),
        SS_REPO: String(repo.id), SS_NODE: process.execPath, SS_HOOK: hook, SS_URL: c.origin, ADMINS: process.env.ADMINS ?? '', ONCALL: process.env.ONCALL ?? '',
        ...(process.env.SS_CLAIM_TTL ? { SS_CLAIM_TTL: process.env.SS_CLAIM_TTL } : {}),
        // the experiment switches the push hooks read (SS_CLAIMS, SS_NUDGES, SS_AGENTS_WRITE), passed on when the site has them set
        ...Object.fromEntries(['SS_CLAIMS', 'SS_NUDGES', 'SS_AGENTS_WRITE'].filter(k => process.env[k]).map(k => [k, process.env[k]!])),
      })
    })
  }
}
