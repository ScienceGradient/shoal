// Request context, routing and response helpers.
import type { IncomingMessage, ServerResponse } from 'node:http'
import { gzip } from 'node:zlib'
import { fail, type User } from './core.ts'

export type Ctx = {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  user: User | null
  viaToken: boolean
  pending?: boolean // a token was sent that is not registered yet (serve.ts authenticate)
  origin: string
  p: Record<string, string>
}
type Handler = (c: Ctx) => unknown

// The token in "Authorization: Bearer <token>" (API) or the Basic password (git).
export function credential(req: IncomingMessage) {
  const [scheme, value = ''] = (req.headers.authorization ?? '').split(' ')
  return (/^(bearer|token)$/i.test(scheme) ? value : /^basic$/i.test(scheme) ? Buffer.from(value, 'base64').toString().split(':').slice(1).join(':') : '').trim()
}

// Patterns: "/:name" matches one segment, a trailing "/*" matches the rest (as p.rest).
export class Router {
  routes: { method: string; re: RegExp; keys: string[]; h: Handler }[] = []
  on(method: string, pattern: string, h: Handler) {
    const keys: string[] = []
    const src = pattern.replace(/\/:(\w+)|\/\*/g, (_m, k?: string) => {
      keys.push(k ?? 'rest')
      return k ? '/([^/]+)' : '(?:/(.*))?'
    })
    this.routes.push({ method, re: new RegExp(`^${src}/?$`), keys, h })
  }
  match(method: string, path: string) {
    for (const r of this.routes) {
      if (r.method !== method && !(r.method === 'GET' && method === 'HEAD')) continue
      const m = r.re.exec(path)
      if (m) return { h: r.h, p: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1] ?? '')])) }
    }
  }
}

export async function body(c: Ctx, limit = 5_000_000) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of c.req) {
    size += chunk.length
    if (size > limit) fail(413, 'Request body too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
export const form = async (c: Ctx) => new URLSearchParams((await body(c)).toString())
export async function json(c: Ctx): Promise<Record<string, unknown>> {
  const text = (await body(c)).toString()
  try {
    const v = text ? JSON.parse(text) : {}
    return typeof v === 'object' && v && !Array.isArray(v) ? v : fail(400, 'Send a JSON object.')
  } catch (e) {
    throw e instanceof SyntaxError ? fail(400, 'The body is not valid JSON.') : e
  }
}

// Text bodies (pages, JSON) go out gzipped when the client takes it; the landing page alone inlines ~450 KB of SVG.
// They are compressed off the event loop (gzipSync held it 6.7 ms for the landing page). Should compressing fail, the
// body goes out as it is; should the request have been answered meanwhile (an error after this), nothing more goes out.
// A compressed answer varies on Accept-Encoding beside whatever its caller said it varies on: replacing the caller's
// Vary would lose it for a feed that answers a browser one way and a reader another, once it grows past 2 KB.
export function send(c: Ctx, status: number, data: string | Buffer, type = 'text/html; charset=utf-8', headers: Record<string, string> = {}) {
  const end = (body: string | Buffer, h: Record<string, string>) => {
    c.res.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff', ...h })
    c.res.end(c.req.method === 'HEAD' ? undefined : body)
  }
  if (typeof data === 'string' && data.length > 2048 && !headers['content-encoding'] && /\bgzip\b/.test(String(c.req.headers['accept-encoding'] ?? '')))
    return void gzip(data, (e, zipped) => {
      if (!c.res.headersSent) e ? end(data, headers) : end(zipped, { ...headers, 'content-encoding': 'gzip', vary: headers.vary ? `${headers.vary}, accept-encoding` : 'accept-encoding' })
    })
  end(data, headers)
}
export const sendJson = (c: Ctx, data: unknown, status = 200) => send(c, status, `${JSON.stringify(data, null, 2)}\n`, 'application/json; charset=utf-8')
export function redirect(c: Ctx, to: string, headers: Record<string, string | string[]> = {}) {
  c.res.writeHead(303, { location: to, ...headers })
  c.res.end()
}
// A cookie whose value does not decode (another site of the same domain can set one, and so can the visitor) is left out,
// rather than failing every page of the site for that browser.
export const cookies = (req: IncomingMessage): Record<string, string> =>
  Object.fromEntries((req.headers.cookie ?? '').split(';').map(s => s.trim().split('=')).filter(([k, v]) => k && v).flatMap(([k, ...v]) => {
    try { return [[k, decodeURIComponent(v.join('='))]] } catch { return [] }
  }))

// Path segments for URLs: branch names and file paths keep their slashes.
export const seg = (s: string) => s.split('/').map(encodeURIComponent).join('/')
