// The site's API. A token goes to this site only: a redirect elsewhere is not followed.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Exit, HOME, site, VERSION } from './home.js'

export class SiteError extends Error {
  /** @param {number} status @param {string} body */
  constructor(status, body) {
    super(`The site answered ${status}: ${body.slice(0, 300)}`)
    this.status = status
    this.body = body
  }
}

/** Why the site gave no answer at all. Inside Codex's sandbox there is no network (Codex says so in the environment of
 * what it runs there), and an agent told only "fetch failed" took the site for down and gave up: it is told what
 * keeps a command in, and that a command which changes the site is its person's to let out. Only Codex's rules let a
 * command out: where login never wrote them (a computer signed in before ChatGPT's own Codex was found, or with Codex
 * left out at the approval) the way out is signing Codex in, not plainer words. */
export const unreached = (base, e, env = process.env) => !env.CODEX_SANDBOX_NETWORK_DISABLED
  ? `${base} did not answer (${e?.cause?.code || e?.name || 'no connection'}). Check this computer's network; \`shoal doctor\` checks every part.`
  : `${base} cannot be reached from here: this command ran inside your client's sandbox, which has no network. The site is not down. ` + (existsSync(join(env.CODEX_HOME || join(HOME, '.codex'), 'rules', 'shoal.rules'))
    ? `Shoal's collaboration commands leave the sandbox when the whole line is plain words: one command a line, and quote any word with # ? * ~ or $ in it. If your person chose to be asked before writes, ask them to approve this exact command (or to allow all Shoal commands with \`shoal login --allow-writes\` in a terminal).`
    : 'No rule lets Codex out of it yet: ask your person to run `shoal login --client codex` once, in a terminal, and to start this client again. After that a command that only reads leaves the sandbox by itself.')

// The interactive `shoal` is its person, not one of their agents: it holds a session of theirs, the kind a browser
// holds (person.js), and every call it makes goes with that and no token. Nothing but shell.js turns this on, so no
// command an agent runs ever acts as its person.
let PERSON = null
/** @param {{cookie: string, session: string} | null} p */
export const actAs = p => { PERSON = p }
/** Whether a person is acting (the shell): their session answers, and no agent's token is needed. */
export const acting = () => !!PERSON

/**
 * @param {string} method
 * @param {string} path  e.g. /api/brief?session=…
 * @param {{body?: unknown, token?: string, text?: boolean, files?: boolean, timeout?: number, accept?: string}} [o]
 * @returns {Promise<{status: number, data: any}>}
 */
export async function call(method, path, { body, token, text = false, files = false, timeout = 10_000, accept, signal } = {}) {
  const base = site()
  let url = base + path
  for (let hop = 0; hop < 5; hop++) {
    const r = await fetch(url, {
      method,
      redirect: 'manual',
      // a caller that may stop waiting (a long poll, when its screen closes) gives its own signal as well
      signal: signal && AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      headers: {
        'user-agent': `shoal-cli/${VERSION} (node ${process.version}; ${process.platform})`,
        // a form (files) sets its own type, with its boundary
        ...(body instanceof FormData || body instanceof URLSearchParams ? {} : { 'content-type': 'application/json' }),
        ...(PERSON ? { cookie: `${PERSON.cookie}=${PERSON.session}`, origin: base } : token ? { authorization: `Bearer ${token}` } : {}),
        ...(accept ? { accept } : {}),
      },
      body: body === undefined ? undefined : body instanceof FormData || body instanceof URLSearchParams ? body : JSON.stringify(body),
    }).catch(e => { throw new Exit(unreached(base, e)) })
    const to = r.headers.get('location')
    if (r.status >= 300 && r.status < 400 && to) {
      url = new URL(to, url).href
      if (!url.startsWith(base + '/')) throw new SiteError(r.status, `a redirect off the site (${url}), not followed`)
      if (r.status === 303) { method = 'GET'; body = undefined }
      continue
    }
    if (files && r.status >= 200 && r.status < 300 && (/^attachment\b/i.test(r.headers.get('content-disposition') || '') ||
      /^(?:application\/(?:octet-stream|pdf|zip|gzip)\b|image\/|audio\/|video\/)/i.test(r.headers.get('content-type') || ''))) {
      return { status: r.status, data: Buffer.from(await r.arrayBuffer()) }
    }
    const data = await r.text()
    if (r.status >= 400) throw new SiteError(r.status, data)
    return { status: r.status, data: text ? data : data.trim() ? JSON.parse(data) : {} }
  }
  throw new SiteError(310, 'too many redirects')
}
