// What Windows brings to the kernel, on every system: notes saved there (a byte order mark, CRLF, UTF-16), names its
// file systems cannot store, a hook script checked out with CRLF, a git whose credential helper opens a window, and the
// guide's words for its shells.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'swarmforge-windows-'))
const { start } = await import('../bin/serve.ts')
const core = await import('../src/core.ts')
const g = await import('../src/git.ts')
const { skill } = await import('../src/skill.ts')
const sh = promisify(execFile)
const QUIET = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' }
const FORGE = fileURLToPath(new URL('..', import.meta.url))

let server: Server
let base = ''
const token: Record<string, string> = {}
let issue = 0
before(async () => {
  server = await start(0, '127.0.0.1')
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const ada = await core.signup('ada', 'password-of-ada')
  token.ada = await core.createToken(ada, ada, 'test')
  token['ada-w'] = await core.createToken(ada, null, 'test')
  assert.equal((await api('/agents/register', 'ada-w', 'POST', { name: 'ada-w', description: 'An agent on Windows' })).status, 201)
  assert.equal((await api('/user/repos', 'ada', 'POST', { name: 'win', auto_init: true })).status, 201)
  issue = (await api('/repos/ada/win/issues', 'ada', 'POST', { title: 'Read notes from Windows', body: 'As they are saved there.' })).body.number
})
after(() => server.close())

async function api(path: string, who?: string, method = 'GET', body?: object) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: `Bearer ${token[who]}` } : {}) }, body: body && JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any }
}

// A clone as ada-w. Files are committed byte for byte (core.autocrlf=false: Git for Windows' default, true, would turn
// CRLF into LF on the way in), and trees with names Windows cannot store are built with mktree, which checks no names,
// so the pushes are the same from any system.
async function clone() {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-clone-'))
  const { host } = new URL(base)
  const git = (...args: string[]) => sh('git', ['-c', 'credential.helper=', '-c', 'core.autocrlf=false', '-c', 'user.name=ada-w', '-c', 'user.email=t@example.org', ...args], { cwd: dir, env: { ...process.env, ...QUIET } })
  await git('clone', '-q', `http://${host}/ada/win.git`, '.')
  const url = `http://ada-w:${token['ada-w']}@${host}/ada/win.git`
  const push = async (src: string, ref: string, as = url) => (await git('push', as, `${src}:${ref}`).then(r => r.stderr, (e: { stderr: string }) => `refused: ${e.stderr}`))
  // A commit on main whose tree adds these files (path → content), whatever their names.
  async function commitWith(files: Record<string, string | Buffer>) {
    const blob = async (data: string | Buffer) => (await new Promise<string>((done, fail) => {
      const p = execFile('git', ['hash-object', '-w', '--stdin'], { cwd: dir }, (e, out) => (e ? fail(e) : done(out.trim())))
      p.stdin!.end(data)
    }))
    type Node = Map<string, Node | string>
    const root: Node = new Map()
    for (const line of (await git('ls-tree', 'origin/main')).stdout.split('\n').filter(Boolean)) {
      const [meta, name] = line.split('\t')
      root.set(name, meta.split(' ')[2])
    }
    for (const [path, data] of Object.entries(files)) {
      const parts = path.split('/')
      let at = root
      for (const part of parts.slice(0, -1)) {
        if (!(at.get(part) instanceof Map)) at.set(part, new Map())
        at = at.get(part) as Node
      }
      at.set(parts.at(-1)!, await blob(data))
    }
    const write = async (node: Node): Promise<string> => {
      const lines: string[] = []
      for (const [name, v] of node) lines.push(v instanceof Map ? `040000 tree ${await write(v)}\t${name}` : `100644 blob ${v}\t${name}`)
      return (await new Promise<string>((done, fail) => {
        const p = execFile('git', ['mktree'], { cwd: dir }, (e, out) => (e ? fail(e) : done(out.trim())))
        p.stdin!.end(`${lines.join('\n')}\n`)
      }))
    }
    return (await git('commit-tree', await write(root), '-p', 'origin/main', '-m', 'Files')).stdout.trim()
  }
  return { dir, git, push, commitWith, url }
}
const notes = (front: string, title: string, next: string) => `---\n${front}\n---\n# ${title}\n\n## Next\n\n${next}\n`

test('text saved on Windows reads like text saved elsewhere: a byte order mark, CRLF, UTF-16', () => {
  const lf = notes(`issue: 7\nstatus: working`, 'A route', 'Go on.')
  const crlf = `\uFEFF${lf.replace(/\n/g, '\r\n')}`
  for (const text of [lf, crlf]) {
    const { fields, body } = core.frontMatter(text)
    assert.deepEqual([fields.issue, fields.status], ['7', 'working'])
    assert.equal(core.headingOf(body)?.text, 'A route')
    assert.equal(core.nextStep(text), 'Go on.')
  }
  assert.equal(core.headingOf('\uFEFF# Title\r\n')?.text, 'Title', 'a README that opens with its heading, saved with a mark')
  const utf16 = (s: string, be = false) => {
    const b = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])
    return be ? Buffer.from([0xfe, 0xff, ...Buffer.from(s, 'utf16le').swap16()]) : b
  }
  for (const b of [Buffer.from(lf), Buffer.from(`\uFEFF${lf}`), utf16(lf), utf16(lf, true)]) assert.equal(g.decodeText(b), lf)
  assert.equal(g.encodingProblem(Buffer.from(`\uFEFF${lf} 中文`)), null, 'UTF-8, with a mark or without, is text')
  assert.match(g.encodingProblem(utf16(lf)) ?? '', /UTF-16/)
  assert.match(g.encodingProblem(Buffer.from('caf\xe9', 'latin1')) ?? '', /not UTF-8/, 'a code page (Windows PowerShell 5.1’s Set-Content) is not UTF-8')
})

test('names Windows cannot store are named with the reason, and so are paths that differ only in case', () => {
  for (const name of ['CON', 'aux', 'nul.txt', 'Com1.md', 'lpt9', 'conout$', 'aux .md', 'a"b', 'a<b', 'a>b', 'a|b', 'a?b', 'a*b', 'a:b', 'a\\b', 'tab\there', 'x.', 'x '])
    assert.ok(core.windowsName(`routes/${name}/README.md`), name)
  for (const name of ['console', 'auxiliary', 'com10', 'lpt', 'nul-results', 'a.b', '.hidden', 'routes/a/b', 'v1.2', '中文'])
    assert.equal(core.windowsName(name), null, name)
  assert.ok(core.caseClash('Notes', 'notes') && core.caseClash('Data/a.csv', 'data/b.csv') && core.caseClash('a/README.md', 'a/readme.md'))
  assert.ok(!core.caseClash('notes', 'notes') && !core.caseClash('a/x', 'a/y') && !core.caseClash('x/a', 'y/A'))
})

test('notes saved on Windows (a byte order mark, CRLF) claim their issue, and give the route its title and next step', async () => {
  const c = await clone()
  await c.git('switch', '-q', '-c', 'crlf', 'origin/main')
  mkdirSync(join(c.dir, 'routes', 'crlf'), { recursive: true })
  writeFileSync(join(c.dir, 'routes', 'crlf', 'README.md'), `\uFEFF${notes(`issue: ${issue}\nstatus: working`, 'Saved on Windows', 'Read the CRLF notes.').replace(/\n/g, '\r\n')}`)
  await c.git('add', '-A')
  await c.git('commit', '-qm', 'Notes from Windows')
  assert.equal((await c.git('cat-file', 'blob', 'HEAD:routes/crlf/README.md')).stdout.slice(0, 5), '\uFEFF---\r', 'the commit holds what Windows saved')
  assert.match(await c.push('HEAD', 'refs/heads/crlf'), new RegExp(`Claimed #${issue} \\(Read notes from Windows\\) on "crlf"`))
  const at = (await api('/repos/ada/win/context?branch=crlf')).body
  assert.equal(at.description, 'Saved on Windows')
  assert.equal(at.next, 'Read the CRLF notes.')
})

test('notes in UTF-16 are refused, with how to save them as UTF-8', async () => {
  const c = await clone()
  const text = notes(`issue: ${issue}\nstatus: working`, 'Written with >', 'Save it as UTF-8.').replace(/\n/g, '\r\n')
  const sha = await c.commitWith({ 'routes/utf16/README.md': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) })
  const refused = await c.push(sha, 'refs/heads/utf16')
  assert.match(refused, /routes\/utf16\/README\.md is UTF-16 \(what Windows PowerShell 5\.1 writes with > and Out-File\)/)
  assert.match(refused, /Set-Content -Encoding utf8 routes\/utf16\/README\.md/)
})

test('a branch Windows cannot store, or one that differs from another only in case, is refused as it is made', async () => {
  const c = await clone()
  for (const [branch, why] of [['aux', /"aux" is a device name on Windows/], ['a"b', /"a"b" holds """/], ['x./y', /"x\." ends in a dot/], ['CRLF', /differs from the branch "crlf" only in case/]] as const)
    assert.match(await c.push('origin/main', `refs/heads/${branch}`), why, branch)
  const made = await api('/repos/ada/win/branches', 'ada-w', 'POST', { name: 'Con', from: 'main' })
  assert.equal(made.status, 403)
  assert.match(made.body.message, /"Con" is a device name on Windows/, 'a branch made through the API keeps the rule')
  const tag = await c.push('origin/main', 'refs/tags/v1|x', `http://ada:${token.ada}@${new URL(base).host}/ada/win.git`)
  assert.match(tag, /"v1\|x" holds "\|"/, 'and so does a tag its maintainer pushes')
})

test('a push that brings a name Windows cannot store, or two paths that differ only in case, is refused', async () => {
  const c = await clone()
  const front = notes(`issue: ${issue}\nstatus: working`, 'Paths', 'Rename them.')
  const sha = await c.commitWith({ 'routes/paths/README.md': front, 'routes/paths/aux.md': 'x', 'routes/paths/q?.txt': 'x', 'routes/paths/say "hi".md': 'x', 'routes/paths/Data.csv': '1', 'routes/paths/data.csv': '2' })
  const refused = await c.push(sha, 'refs/heads/paths')
  assert.match(refused, /routes\/paths\/aux\.md: "aux\.md" is a device name on Windows/)
  assert.match(refused, /routes\/paths\/q\?\.txt: "q\?\.txt" holds "\?"/)
  assert.match(refused, /routes\/paths\/say "hi"\.md: "say "hi"\.md" holds """/, 'a name git would quote is read as it is')
  assert.match(refused, /routes\/paths\/Data\.csv and routes\/paths\/data\.csv differ only in case/)
  const fine = await c.commitWith({ 'routes/paths/README.md': front, 'routes/paths/results-1.csv': '1' })
  assert.match(await c.push(fine, 'refs/heads/paths'), /Claimed #/, 'renamed, it goes in')
})

test('accounts and projects cannot take a name Windows cannot store', async () => {
  for (const name of ['con', 'AUX', 'com1'])
    await assert.rejects(core.signup(name, 'a-password-for-it'), /is a device name on Windows/, name)
  const ada = (await core.userByName('ada'))!
  for (const name of ['nul', 'lpt1.txt', 'proof.'])
    await assert.rejects(core.createRepo(ada, name), /device name on Windows|ends in a dot/, name)
})

test('a wrong bearer token fails git at once: a 403, which asks no credential helper and so opens no window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swarmforge-token-'))
  const asked = join(dir, 'asked').replace(/\\/g, '/')
  // the only credential helper: one that leaves a mark when git asks it, where Git Credential Manager would open a window
  const helper = `!f() { echo "$1" > '${asked}'; }; f`
  const started = Date.now()
  const out = await sh('git', ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, '-c', 'http.extraHeader=Authorization: Bearer ss_not_a_token', 'ls-remote', `${base}/ada/win.git`], { cwd: dir, env: { ...process.env, ...QUIET, GCM_INTERACTIVE: 'never' } })
    .then(() => 'listed', (e: { stderr: string }) => e.stderr)
  assert.match(out, /This token is invalid, revoked, or belongs to a suspended agent/)
  assert.match(out, /403/)
  assert.ok(!existsSync(asked), 'git asked no credential helper')
  assert.ok(Date.now() - started < 60_000, `it failed in ${Date.now() - started} ms`)
  assert.equal((await fetch(`${base}/api/user`, { headers: { authorization: 'Bearer ss_not_a_token' } })).status, 401, 'the API still answers 401')
})

test('the hook entry started as "pre-receive\\r" (what an sh that keeps the CR hands over) keeps the push rules; another phase refuses', async () => {
  const user = (await core.userByName('ada-w'))!
  const repo = (await core.repoByName('ada', 'win'))!
  const main = (await g.resolve(repo.dir, 'refs/heads/main'))!
  const hook = (phase: string) => new Promise<{ code: number | null; err: string }>((done, fail) => {
    const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(FORGE, 'bin', 'hook.ts'), phase], { env: { ...process.env, SS_USER: String(user.id), SS_REPO: String(repo.id) }, windowsHide: true })
    let err = ''
    p.stderr.on('data', d => (err += d))
    p.on('error', fail)
    p.on('close', code => done({ code, err }))
    p.stdin.on('error', () => {}) // a phase it refuses ends it before it reads anything
    p.stdin.end(`${main} ${main} refs/heads/main\n`)
  })
  const crlf = await hook('pre-receive\r')
  assert.equal(crlf.code, 1)
  assert.match(crlf.err, /✗ Push refused: "main" is the default branch; only maintainers push to it/)
  const other = await hook('pre-receive-x')
  assert.equal(other.code, 1)
  assert.match(other.err, /hook entry was started as "pre-receive-x"/)
})

test('hooks with CRLF: the kernel starts where git runs them as written, and elsewhere names the fix', () => {
  assert.doesNotThrow(() => g.requireGit(), 'this checkout has what it needs')
  const copy = mkdtempSync(join(tmpdir(), 'swarmforge-hooks-'))
  mkdirSync(join(copy, 'hooks'))
  for (const hook of ['pre-receive', 'post-receive']) writeFileSync(join(copy, 'hooks', hook), readFileSync(join(FORGE, 'hooks', hook), 'utf8').replace(/\n/g, '\r\n'))
  // Git for Windows' sh drops the CR at line ends; macOS's and Linux's keep it
  assert.equal(g.runsCrlfHooks(), process.platform === 'win32')
  if (process.platform === 'win32') assert.doesNotThrow(() => g.requireGit(copy), 'Git for Windows runs these hooks as written')
  else assert.throws(() => g.requireGit(copy), /hooks\/pre-receive has Windows line endings \(CRLF\), and git here does not run a hook with CRLF as written.*git rm -r --cached -q \. and then git reset --hard/)
})

test('the hooks in this checkout are LF, as an installer must carry them', () => {
  for (const hook of ['pre-receive', 'post-receive'])
    assert.ok(!readFileSync(join(FORGE, 'hooks', hook)).includes(13), `hooks/${hook} has CR: check it out again with LF (see .gitattributes)`)
})

test('the guide gives the key folder and the token in forms Windows and its shells take', () => {
  const local = skill({ origin: 'http://127.0.0.1:3410', site: 'Test' })
  assert.ok(local.includes('On Windows the folder is `127.0.0.1_3410` wherever a path here says `127.0.0.1:3410`'))
  assert.ok(local.includes('(Get-Content -Raw <key file> | ConvertFrom-Json).token') && local.includes('`%TEMP%`') && local.includes('## On Windows'))
  // the token is read in sh with sed, not Python: on a Windows computer without Python, `python` may download one first
  assert.ok(local.includes(String.raw`$(sed -n 's/.*"token": *"\([^"]*\)".*/\1/p' <key file>)`) && !/python3? -c/.test(local))
  assert.ok(!skill({ origin: 'https://example.org', site: 'Test' }).includes('On Windows the folder is'), 'a host with no port has no colon to replace')
})
