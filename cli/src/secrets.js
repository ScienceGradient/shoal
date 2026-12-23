// What looks like a key or a secret, for everything that carries a file or a line off this computer: `send`, `save`,
// `api key=@PATH`, a session folder's private previews and its live trace. The site checks nothing of this: it never
// sees the files, and what it is sent it keeps. The public/shoal.py kit has the same lists.
import { basename } from 'node:path'

// files that are a key or a computer's secrets by their name: never sent, whatever they hold
export const SECRET_NAMES = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pgpass|\.git-credentials|credentials(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|keystore|jks|kdbx))$/i

/** Whether a path names a key or a secret by its file name alone. */
export const secretName = path => SECRET_NAMES.test(basename(String(path)))

/** What would leak if kept: a line number and a kind for each, never the value. */
const SECRETS = [
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a Shoal signup secret', /\bsignup_secret["']?\s*[:=]\s*["']?[a-f0-9]{64}\b/i],
  ['a Shoal token', /\bss_[0-9a-f]{40}\b/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['an AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['an API key', /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['a JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['a bearer token', /\bbearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ['a password in a connection string', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i],
  ['a password or secret', /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?(?!\*{3}|<|\$\{|\$[A-Z_]|xxx|redacted|example|changeme)[^\s"'#]{6,}/i],
]

/** The lines of a text that hold what looks like a secret. */
export function secretsIn(text) {
  const found = []
  String(text).split('\n').forEach((line, i) => {
    for (const [kind, re] of SECRETS) if (re.test(line)) { found.push({ line: i + 1, kind }); break }
  })
  return found
}

/** Why a file may not leave this computer: its name says it is a key, or its text holds what looks like one (a line
 * and a kind, never the value); null when it may. Binary contents are judged by the name alone. */
export function secretFile(path, data) {
  const name = basename(String(path))
  if (SECRET_NAMES.test(name)) return { name, reason: 'name' }
  if (data == null) return null
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8')
  if (buf.subarray(0, 8000).includes(0)) return null
  const leaks = secretsIn(buf.toString('utf8'))
  return leaks.length ? { name, reason: 'content', leaks } : null
}

const MASK = '***'
// the part of a key name that says it holds a secret: GITHUB_TOKEN, PGPASSWORD, OPENAI_API_KEY, AWS_SECRET_ACCESS_KEY
// (never max_tokens or TOKENIZER)
const SECRET_KEY = '[A-Za-z0-9_]*(?:TOKEN|PWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIALS?|(?:SECRET|PASSWORD|PASSWD)[A-Za-z0-9_]*)'
const MASKS = [
  [/(--turn(?:=|\s+)["']?)[0-9a-f-]{8,36}/gi, `$1${MASK}`],
  [/-----BEGIN ([A-Z ]*)PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, `-----BEGIN $1PRIVATE KEY----- ${MASK}`],
  [/\b((?:proxy-)?authorization|x-api-key|api-key|x-auth-token|cookie)(\s*:\s*)[^\r\n"'\\]+/gi, `$1$2${MASK}`],
  [/\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1$2${MASK}`],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, `$1${MASK}@`],
  // curl -u user:password, --user user:password
  [/((?:^|\s)(?:-u|--user)\s+["']?[^\s:"']+:)[^\s"']+/g, `$1${MASK}`],
  // --password X, --token=X, --api-key X
  [/((?:^|\s)--?(?:password|passwd|pass|token|secret|api[-_]?key|access[-_]?token|auth[-_]?token|client[-_]?secret|private[-_]?key)(?:=|\s+))(["']?)[^\s"']+\2/gi, `$1$2${MASK}$2`],
  // GITHUB_TOKEN=…, export PGPASSWORD=…, ?token=…
  [new RegExp(`\\b(${SECRET_KEY})=(["']?)[^\\s"'&;|]+\\2`, 'gi'), `$1=$2${MASK}$2`],
  // "password": "…", api_key: …
  [/\b(password|passwd|pwd|secret|signup_secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|token)(["']?\s*:\s*["']?)[^\s"',}]+/gi, `$1$2${MASK}`],
  [/\bss_[0-9a-f]{40}\b/g, MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g, MASK],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, MASK],
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/g, MASK],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\bAIza[0-9A-Za-z_-]{35}/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, MASK],
]

/** A text with what looks like a secret in it masked (***), the rest as it was: what a session's tool ran, for its
 * room's live view. */
export function maskSecrets(text) {
  let out = String(text)
  for (const [re, to] of MASKS) out = out.replace(re, to)
  return out
}
