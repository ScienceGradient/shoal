// Thin wrappers over the git CLI. Repositories are bare, one per project, under DATA/repos.
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DATA, ROOT } from './db.ts'

export const ZERO = '0'.repeat(40)
export const repoDir = (owner: string, name: string) => join(DATA, 'repos', owner.toLowerCase(), `${name.toLowerCase()}.git`)

// most: the bytes of output wanted at most; past them git is stopped, and what came is the answer (longer than most).
type Opts = { input?: string | Buffer; env?: Record<string, string>; ok?: number[]; elsewhere?: boolean; most?: number }
// Inside a git hook, these point git at the pushing repository (and its quarantined objects) whatever the directory;
// a command about another repository (`elsewhere`) runs without them.
const HOOK_VARS = /^GIT_(DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|QUARANTINE_PATH|INDEX_FILE|WORK_TREE)$/
// That environment is worked out once: only a hook's process has them, and its environment is set as it starts. A
// command with nothing to add gets none, so git inherits this process's own without a copy of it each time.
const outside = Object.keys(process.env).some(k => HOOK_VARS.test(k)) ? Object.fromEntries(Object.entries(process.env).filter(([k]) => !HOOK_VARS.test(k))) : undefined
const envFor = (o: Opts) => {
  const base = o.elsewhere ? outside : undefined
  return o.env ? { ...(base ?? process.env), ...o.env } : base
}

// At most this many git processes at once: a host's page over hundreds of projects asks for several of each at the
// same time. A finishing process hands its slot to the next one waiting.
const MAX = 24
let running = 0
const waiting: (() => void)[] = []
export async function run(dir: string, args: string[], o: Opts = {}): Promise<{ out: Buffer; code: number }> {
  if (running < MAX) running++
  else await new Promise<void>(go => waiting.push(go))
  try {
    return await spawnGit(dir, args, o)
  } finally {
    const next = waiting.shift()
    if (next) next()
    else running--
  }
}
function spawnGit(dir: string, args: string[], o: Opts): Promise<{ out: Buffer; code: number }> {
  return new Promise((resolve, reject) => {
    // windowsHide: a kernel started without a console (by the desktop app) opens no window for each git it runs
    const p = spawn('git', ['-c', 'core.quotePath=false', '-c', 'safe.bareRepository=all', ...args], { cwd: dir, env: envFor(o), windowsHide: true })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const most = o.most ?? Infinity
    let size = 0
    p.stdout.on('data', d => {
      if (size > most) return
      out.push(d)
      // Past most, git is stopped. On Windows the process started is often Git for Windows' launcher (cmd\git.exe),
      // which the kill ends without the git it started; closing the pipe stops that one too, at its next write.
      if ((size += d.length) > most) {
        p.stdout.destroy()
        p.kill()
      }
    })
    p.stderr.on('data', d => err.push(d))
    p.on('error', reject)
    p.on('close', code => {
      if (code === 0 || size > most || o.ok?.includes(code ?? -1)) resolve({ out: Buffer.concat(out), code: code ?? -1 })
      else reject(new Error(`git ${args[0]} failed: ${Buffer.concat(err).toString().trim()}`))
    })
    p.stdin.on('error', () => {})
    p.stdin.end(o.input)
  })
}
export const git = async (dir: string, args: string[], o?: Opts) => (await run(dir, args, o)).out.toString()

export const init = (dir: string) => run(ROOT, ['init', '--bare', '--quiet', '--initial-branch=main', dir])
export const headBranch = async (dir: string) => (await git(dir, ['symbolic-ref', '--short', 'HEAD'])).trim()
export const setHead = (dir: string, branch: string) => git(dir, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`])
export const validBranch = async (name: string) =>
  !name.startsWith('-') && name !== 'HEAD' && (await run(ROOT, ['check-ref-format', `refs/heads/${name}`], { ok: [1, 128] })).code === 0

export async function resolve(dir: string, rev: string): Promise<string | null> {
  if (!rev || rev.startsWith('-')) return null
  const { out, code } = await run(dir, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], { ok: [1, 128] })
  return code === 0 ? out.toString().trim() : null
}

export type Ref = { name: string; sha: string; time: number; subject: string }
// The branches, the most recently active first; with `contains`, only those that contain that commit.
export async function branches(dir: string, contains?: string): Promise<Ref[]> {
  const fmt = '%(refname:lstrip=2)%00%(objectname)%00%(committerdate:unix)%00%(contents:subject)'
  const out = await git(dir, ['for-each-ref', ...(contains ? ['--contains', contains] : []), '--sort=-committerdate', `--format=${fmt}`, 'refs/heads'])
  return out.split('\n').filter(Boolean).map(l => {
    const [name, sha, t, subject] = l.split('\0')
    return { name, sha, time: Number(t) * 1000, subject }
  })
}
// Where pushed history meets the history that other branches and tags already have: the first-parent boundary of the
// commits that only `branch` reaches, or sha itself when it has nothing new. Null when it shares nothing. Only branches
// and tags count: a host's hidden refs (a job's result, say) are not the project's history.
export async function forkPoint(dir: string, sha: string, branch: string) {
  const out = await git(dir, ['rev-list', '--first-parent', '--boundary', sha, '--not', `--exclude=${branch}`, '--branches', '--tags'])
  const lines = out.split('\n').filter(Boolean)
  return lines.length ? (lines.find(l => l.startsWith('-'))?.slice(1) ?? null) : sha
}
export const containing = async (dir: string, sha: string) =>
  (await git(dir, ['for-each-ref', '--format=%(refname:lstrip=2)', '--contains', sha, 'refs/heads'])).split('\n').filter(Boolean)

export type Commit = { sha: string; parents: string[]; author: string; email: string; time: number; committer: string; committer_email: string; committed: number; subject: string; body: string }
const FMT = '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%s%x1f%b%x1e'
const commits = (out: string): Commit[] =>
  out.split('\x1e').map(s => s.trim()).filter(Boolean).map(s => {
    const [sha, parents, author, email, t, committer, committerEmail, ct, subject, body] = s.split('\x1f')
    return { sha, parents: parents ? parents.split(' ') : [], author, email, time: Number(t) * 1000, committer, committer_email: committerEmail, committed: Number(ct) * 1000, subject, body: body.trim() }
  })
export const log = async (dir: string, rev: string, o: { path?: string; skip?: number; n?: number } = {}) =>
  commits(await git(dir, ['log', FMT, `-n${o.n ?? 30}`, `--skip=${o.skip ?? 0}`, rev, '--', ...(o.path ? [o.path] : [])]))
export const commit = async (dir: string, sha: string) => (await log(dir, sha, { n: 1 }))[0]
// The last commit of each of several paths, in one go: a directory page lists up to 60 files, and asking for each one on
// its own was 60 git processes per page view. One log of the directory is walked newest first and each path goes to the
// entry it sits under; a path no commit in that log touched is asked for on its own, which is the old way for the few.
// `prefix` is the directory the names are in, relative to the repository root (empty at the root).
export async function lastCommits(dir: string, rev: string, names: string[], prefix = '', n = 200): Promise<Map<string, Commit>> {
  const found = new Map<string, Commit>()
  if (!names.length) return found
  const paths = names.map(x => (prefix ? `${prefix}/${x}` : x))
  // -z: every field NUL-terminated, so a name with a quote or a newline in it is read as it is. A commit's record starts
  // with \x1e, and the names after it are its own, but the first name rides in the same field as the record's last line
  // (`…\x1fsubject\nname`), which is why the first field gets split on its newline rather than taken whole. No body: a
  // body's lines would read as file names.
  const out = await git(dir, ['log', '-z', `-n${n}`, '--name-only', '--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%s%x1f', rev, '--', ...paths])
  const under = (p: string) => {
    const rest = prefix && p.startsWith(`${prefix}/`) ? p.slice(prefix.length + 1) : prefix ? '' : p
    return rest ? rest.split('/')[0] : ''
  }
  const take = (name: string) => {
    const seg = under(name)
    if (seg && names.includes(seg) && head && !found.has(seg)) found.set(seg, head)
  }
  let head: Commit | undefined
  for (const part of out.split('\0')) {
    if (!part) continue
    if (part.startsWith('\x1e')) {
      const [, ...rest] = part.split('\n')
      head = commits(`${part.slice(1).split('\n')[0]}\x1e`)[0]
      for (const line of rest) take(line)
    } else for (const line of part.split('\n')) take(line)
  }
  // what the one log did not reach: a file last touched before the commits it holds
  await Promise.all(names.filter(x => !found.has(x)).map(async x => {
    const c = await log(dir, rev, { path: prefix ? `${prefix}/${x}` : x, n: 1 })
    if (c[0]) found.set(x, c[0])
  }))
  return found
}
export const count = async (dir: string, range: string) => Number((await git(dir, ['rev-list', '--count', range])).trim())

export async function aheadBehind(dir: string, base: string, head: string) {
  const [behind, ahead] = (await git(dir, ['rev-list', '--left-right', '--count', `${base}...${head}`])).trim().split(/\s+/).map(Number)
  return { ahead, behind }
}
export async function mergeBase(dir: string, a: string, b: string) {
  const { out, code } = await run(dir, ['merge-base', a, b], { ok: [1] })
  return code ? null : out.toString().trim()
}
export const isAncestor = async (dir: string, a: string, b: string) => (await run(dir, ['merge-base', '--is-ancestor', a, b], { ok: [1] })).code === 0

export type Entry = { mode: string; type: 'blob' | 'tree' | 'commit'; sha: string; size: number; name: string }
export async function tree(dir: string, sha: string, path: string): Promise<Entry[] | null> {
  const { out, code } = await run(dir, ['ls-tree', '-z', '-l', `${sha}:${path}`], { ok: [128] })
  if (code) return null
  return out.toString().split('\0').filter(Boolean).map(l => {
    const tab = l.indexOf('\t')
    const [mode, type, osha, size] = l.slice(0, tab).split(/\s+/)
    return { mode, type: type as Entry['type'], sha: osha, size: size === '-' ? 0 : Number(size), name: l.slice(tab + 1) }
  }).sort((a, b) => Number(b.type === 'tree') - Number(a.type === 'tree') || a.name.localeCompare(b.name))
}
// The commits that submodules at these paths are pinned to (gitlinks in the commit's tree).
export async function gitlinks(dir: string, sha: string, paths: string[]) {
  const out = paths.length ? await git(dir, ['ls-tree', '-z', sha, '--', ...paths]) : ''
  return new Map(out.split('\0').filter(Boolean).flatMap(l => {
    const tab = l.indexOf('\t')
    const [mode, , osha] = l.slice(0, tab).split(' ')
    return mode === '160000' ? [[l.slice(tab + 1), osha] as const] : []
  }))
}
// The files that the commits new to the project (reachable from sha but from no branch or tag yet) touch: a commit a
// host keeps under a hidden ref, once pushed onto a branch, is new here too. ponytail: like forkPoint, it starts from
// every branch, which a push into a repo with thousands of branches feels. -z: the names as they are, where line by line
// git quotes one that holds a quote, a backslash or a control character, and the checks on it would miss it.
export async function newFiles(dir: string, sha: string) {
  return [...new Set((await git(dir, ['log', '-z', '--format=', '--name-only', sha, '--not', '--branches', '--tags'])).split('\0').filter(Boolean))]
}
// What the kernel needs of the system, checked once as a server starts, so that a missing piece is named with its fix
// instead of failing pushes later:
// - git 2.38 or later: pull requests merge with merge-tree --write-tree, and with an older git every one would fail;
// - an sh for git to run the push hooks with, which are sh scripts. Git for Windows brings one (usr\bin\sh.exe), which
//   git finds as it runs; MinGit leaves it out, and then every push would be refused by a hook that cannot start;
// - hooks/ that git runs as written. Hooks with CRLF endings run as written only where the sh git runs them with drops
//   the CR at line ends, as Git for Windows' does (checked with 2.56.1); macOS's and Linux's keep it. When a hook has
//   CRLF, git itself is asked (runsCrlfHooks).
// root: the kernel's folder, whose hooks/ are checked (another one in tests).
export function requireGit(root = ROOT) {
  const install = process.platform === 'win32' ? 'Install Git for Windows 2.38 or later with its default options (https://git-scm.com/download/win, or winget install --id Git.Git -e), then start again.'
    : process.platform === 'darwin' ? 'Install git 2.38 or later (xcode-select --install, or brew install git), then start again.'
    : 'Install git 2.38 or later with your package manager, then start again.'
  let version: string
  try {
    version = execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true })
  } catch (e) {
    throw new Error(`git did not run (${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'it is not on PATH' : (e as Error).message.trim()}). ${install}`)
  }
  const v = /(\d+)\.(\d+)/.exec(version)
  if (!v || Number(v[1]) * 1000 + Number(v[2]) < 2038)
    throw new Error(`${version.trim()} is too old: pull requests merge with merge-tree --write-tree, which needs git 2.38 or later. ${install}`)
  if (process.platform === 'win32') {
    // a shell alias is run with the same sh, found the same way, as a hook is (the space makes git start sh for it,
    // where a bare word would be started by itself)
    try { execFileSync('git', ['-c', 'alias.ss-sh=!exit 0', 'ss-sh'], { stdio: 'ignore', windowsHide: true }) }
    catch { throw new Error(`git found no sh to run the push hooks with (hooks/ are sh scripts); MinGit and some copies of git bundled with other programs leave it out. ${install}`) }
  }
  const crlf = ['pre-receive', 'post-receive'].filter(hook => readFileSync(join(root, 'hooks', hook)).includes(13))
  if (crlf.length && !runsCrlfHooks())
    throw new Error(`hooks/${crlf[0]} has Windows line endings (CRLF), and git here does not run a hook with CRLF as written (the sh it runs hooks with keeps the CR at line ends; Git for Windows' drops it). Check the kernel out again with LF endings: in its git clone, with your changes committed, run git rm -r --cached -q . and then git reset --hard.`)
}
// Whether git here runs a hook script with CRLF endings as written: it is given one that holds only "exit 0", in a
// repository of its own. Where the CR stays, the script fails, or does not start at all (#!/bin/sh followed by a CR).
export function runsCrlfHooks() {
  const dir = mkdtempSync(join(tmpdir(), 'ss-crlf-'))
  try {
    writeFileSync(join(dir, 'pre-receive'), '#!/bin/sh\r\nexit 0\r\n', { mode: 0o755 })
    execFileSync('git', ['init', '-q', '--bare', join(dir, 'probe.git')], { stdio: 'ignore', windowsHide: true })
    execFileSync('git', ['--git-dir', join(dir, 'probe.git'), '-c', `core.hooksPath=${dir}`, 'hook', 'run', 'pre-receive'], { stdio: 'ignore', windowsHide: true })
    return true
  } catch {
    return false
  } finally {
    removeTemp(dir)
  }
}
// Asked from a hook about another repository (a sub-problem), so without the pushing repository's variables.
export const hasCommit = async (dir: string, sha: string) => (await run(dir, ['cat-file', '-e', `${sha}^{commit}`], { ok: [1, 128], elsewhere: true })).code === 0
export const exists = async (dir: string, sha: string, path: string) => (await run(dir, ['cat-file', '-e', `${sha}:${path}`], { ok: [1, 128] })).code === 0
// The sizes of these files at a commit (those it has).
export async function sizes(dir: string, sha: string, paths: string[]) {
  const out = paths.length ? await git(dir, ['ls-tree', '-l', '-z', sha, '--', ...paths]) : ''
  return new Map(out.split('\0').filter(Boolean).flatMap(l => {
    const tab = l.indexOf('\t')
    const [, type, , size] = l.slice(0, tab).split(/\s+/)
    return type === 'blob' ? [[l.slice(tab + 1), Number(size)] as const] : []
  }))
}
// Which of these paths a commit has, in one call.
export async function present(dir: string, sha: string, paths: string[]) {
  return new Set((await git(dir, ['ls-tree', '-z', '--name-only', sha, '--', ...paths])).split('\0').filter(Boolean))
}
// What is true of a fixed commit stays true, so each such fact is worked out once per process (the promise is kept,
// so concurrent readers share one git call).
const facts = new Map<string, Promise<unknown>>()
export function once<T>(key: string, f: () => Promise<T>): Promise<T> {
  let p = facts.get(key) as Promise<T> | undefined
  if (!p) {
    if (facts.size >= 50_000) facts.clear()
    facts.set(key, (p = f()))
    p.catch(() => facts.delete(key))
  }
  return p
}
// A file at a commit: its size, and its bytes when it has at most max of them; null when the commit has no such file
// (nor one at that path that is a file). One git process reads it and is stopped past max bytes, so a file of any size
// costs at most that much; only for a larger one is its size asked of git again.
export async function blob(dir: string, sha: string, path: string, max = 5_000_000): Promise<{ size: number; data: Buffer | null } | null> {
  const { out, code } = await run(dir, ['cat-file', 'blob', `${sha}:${path}`], { ok: [128], most: max })
  if (code === 128) return null
  if (out.length <= max) return { size: out.length, data: out }
  const s = await run(dir, ['cat-file', '-s', `${sha}:${path}`], { ok: [128] })
  return s.code ? null : { size: Number(s.out.toString()), data: null }
}

// Text as editors on any system save it: UTF-8 with or without a byte order mark (Windows PowerShell 5.1's Set-Content
// -Encoding UTF8 writes one, and front matter behind it went unread), or UTF-16 with one (what 5.1's > and Out-File
// write). It comes back without the mark; line endings stay as they are, and the readers take both.
export function decodeText(b: Buffer) {
  if (b[0] === 0xff && b[1] === 0xfe) return b.toString('utf16le', 2)
  if (b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2, b.length - (b.length % 2))).swap16().toString('utf16le')
  return b.toString('utf8', b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0)
}
// Why a file a person or an agent writes for others to read (notes, a README) cannot be read as text everywhere, or
// null: UTF-16 (git takes it for binary, so it has no diff, and agents on other systems read it as noise), or bytes that
// are no UTF-8 (Windows PowerShell 5.1's Set-Content writes the system's code page).
export function encodingProblem(b: Buffer) {
  const sixteen = (b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff) || b.subarray(0, 8000).includes(0)
  if (sixteen) return 'is UTF-16 (what Windows PowerShell 5.1 writes with > and Out-File)'
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b)
    return null
  } catch {
    return 'is not UTF-8 (Windows PowerShell 5.1 writes the system code page with Set-Content)'
  }
}

// A file's text at a commit; undefined when it is not there or is over max bytes (one git process, as blob's first).
export async function text(dir: string, sha: string, path: string, max = 5_000_000) {
  const { out, code } = await run(dir, ['cat-file', 'blob', `${sha}:${path}`], { ok: [128], most: max })
  return code === 128 || out.length > max ? undefined : decodeText(out)
}
// The texts of many files at a commit, read by one git process; those missing or over max bytes are left out.
export async function texts(dir: string, sha: string, paths: string[], max = 5_000_000) {
  const found = new Map<string, string>()
  const out = paths.length ? (await run(dir, ['cat-file', '--batch'], { input: paths.map(p => `${sha}:${p}\n`).join('') })).out : Buffer.alloc(0)
  let at = 0
  for (const path of paths) {
    const end = out.indexOf(10, at)
    const head = out.subarray(at, end).toString()
    at = end + 1
    if (head.endsWith(' missing')) continue
    const [, type, size] = head.split(' ')
    if (type === 'blob' && +size <= max) found.set(path, decodeText(out.subarray(at, at + +size)))
    at += +size + 1
  }
  return found
}

type Line = { t: '+' | '-' | ' ' | '@'; a?: number; b?: number; s: string }
export type FileDiff = { from: string; to: string; status: 'added' | 'deleted' | 'renamed' | 'modified'; add: number; del: number; binary: boolean; lines: Line[] }
// e.g. diff(dir, ['diff', 'base...head']) or diff(dir, ['show', '--format=', '--diff-merges=first-parent', sha])
export const diff = async (dir: string, args: string[]) => parseDiff(await git(dir, [...args, '-M', '--no-color', '--no-ext-diff']))
function parseDiff(text: string, maxLines = 3000): FileDiff[] {
  const files: FileDiff[] = []
  let f: FileDiff | undefined
  let a = 0, b = 0
  for (const line of text.split('\n')) {
    const m = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
    if (m) { files.push(f = { from: m[1], to: m[2], status: 'modified', add: 0, del: 0, binary: false, lines: [] }); continue }
    if (!f) continue
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line)
    if (h) { [a, b] = [Number(h[1]), Number(h[2])]; f.lines.push({ t: '@', s: line }); continue }
    if (!f.lines.length) {
      if (line.startsWith('new file')) f.status = 'added'
      else if (line.startsWith('deleted file')) f.status = 'deleted'
      else if (line.startsWith('rename from ')) { f.status = 'renamed'; f.from = line.slice(12) }
      else if (line.startsWith('rename to ')) f.to = line.slice(10)
      else if (line.startsWith('Binary files')) f.binary = true
      continue
    }
    const keep = f.lines.length < maxLines // ponytail: long file diffs are cut; the raw diff stays in git
    if (line[0] === '+') { f.add++; if (keep) f.lines.push({ t: '+', b: b++, s: line.slice(1) }) }
    else if (line[0] === '-') { f.del++; if (keep) f.lines.push({ t: '-', a: a++, s: line.slice(1) }) }
    else if (line[0] === ' ' && keep) f.lines.push({ t: ' ', a: a++, b: b++, s: line.slice(1) })
  }
  return files
}

// Three-way merge without a work tree (git >= 2.38). Conflicted paths are listed after the tree.
export async function mergeTree(dir: string, base: string, head: string) {
  const { out, code } = await run(dir, ['merge-tree', '--write-tree', '--name-only', '--no-messages', base, head], { ok: [1] })
  const [tree, ...rest] = out.toString().trim().split('\n')
  return { tree, conflicts: code ? rest.filter(Boolean) : [] }
}

export type Who = { name: string; email: string }
// `who` wrote it; `by` committed it, when that is someone else (the site, writing on someone's behalf).
export async function commitTree(dir: string, tree: string, parents: string[], message: string, who: Who, by: Who = who) {
  const env = { GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_COMMITTER_NAME: by.name, GIT_COMMITTER_EMAIL: by.email }
  return (await git(dir, ['commit-tree', tree, ...parents.flatMap(p => ['-p', p])], { input: message, env })).trim()
}
// Compare-and-swap: fails if the ref no longer points at `old` (ZERO = must not exist).
export const updateRef = (dir: string, ref: string, sha: string, old: string) => git(dir, ['update-ref', ref, sha, old])
export const deleteRef = (dir: string, ref: string, old: string) => git(dir, ['update-ref', '-d', ref, old])

// The tree of `parent` with one file written, built in a throwaway index.
export const treeWith = (dir: string, parent: string | null, path: string, content: string) => treeWithFiles(dir, parent, [{ path, content }])
// Files as blobs, written in one go: each given as content, or as a file on disk to read (`from`); neither stands for a
// removal. The entries can go into several trees. A file read from disk keeps its executable bit: a job's compiled
// solver came back as a plain file, and the checks after it ran nothing but its first answer (RGI v3, IIIb).
type Staged = { path: string; blob: string | null; exec?: boolean }
type Source = { path: string; content?: string | Buffer | null; from?: string }
export async function hashFiles(dir: string, files: Source[]): Promise<Staged[]> {
  const kept = files.filter(f => f.content != null || f.from)
  if (!kept.length) return files.map(f => ({ path: f.path, blob: null }))
  const tmp = mkdtempSync(join(tmpdir(), 'ss-blobs-'))
  try {
    const paths = kept.map((f, i) => {
      if (f.from) return f.from
      const p = join(tmp, String(i))
      writeFileSync(p, f.content!)
      return p
    })
    const blobs = (await git(dir, ['hash-object', '-w', '--stdin-paths'], { input: `${paths.join('\n')}\n` })).trim().split('\n')
    let i = 0
    return files.map(f => ({ path: f.path, blob: f.content == null && !f.from ? null : blobs[i++], exec: !!f.from && executable(f.from) }))
  } finally {
    removeTemp(tmp)
  }
}
// Whether a file on disk is a program. Windows keeps no executable bit (stat() gives every file 0o666, or 0o444), so
// there a file is one when it starts like one: a #! line, or an ELF header (a program for the Linux machines that run
// checks; a Windows .exe needs no bit).
function executable(path: string) {
  if (process.platform !== 'win32') return (statSync(path).mode & 0o111) !== 0
  const head = Buffer.alloc(4)
  const fd = openSync(path, 'r')
  try { readSync(fd, head, 0, 4, 0) } finally { closeSync(fd) }
  return (head[0] === 0x23 && head[1] === 0x21) || head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))
}
// A temporary folder goes once its work is done. On Windows a virus scanner or an indexer may hold a file in it for a
// moment (EBUSY, EPERM): removing is retried, and a folder that still stays is left to the system's cleanup rather than
// failing work that has succeeded.
function removeTemp(dir: string) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
}
// The tree of `parent` (or an empty one) with the entries written in, built in a throwaway index: four git processes
// however many files. A bare repository has no work tree, so a removal is an entry of mode 0.
export async function treeWithEntries(dir: string, parent: string | null, entries: Staged[]) {
  const tmp = mkdtempSync(join(tmpdir(), 'ss-index-'))
  const env = { GIT_INDEX_FILE: join(tmp, 'index') }
  try {
    if (parent) await git(dir, ['read-tree', parent], { env })
    await git(dir, ['update-index', '--index-info'], { env, input: entries.map(e => (e.blob ? `${e.exec ? '100755' : '100644'} ${e.blob}\t${e.path}\n` : `0 ${ZERO}\t${e.path}\n`)).join('') })
    return (await git(dir, ['write-tree'], { env })).trim()
  } finally {
    removeTemp(tmp)
  }
}
// The tree of `parent` with files written, or removed where content is null.
export const treeWithFiles = async (dir: string, parent: string | null, files: Source[]) =>
  treeWithEntries(dir, parent, await hashFiles(dir, files))
// The files that differ from one commit to another (git diff --name-only), read as each caller has git read them:
// renames detected (git's default: a moved file is listed where it went) or not (noRenames: both ends), the names split
// on NULs (z: as git writes them) or on lines (an unusual name stays quoted), only some kinds of change (filter, as
// --diff-filter), only under some pathspecs (paths), and from where `to` meets `from` (base: from...to).
export async function changedFiles(dir: string, from: string, to: string, o: { z?: boolean; noRenames?: boolean; filter?: string; paths?: string[]; base?: boolean } = {}) {
  const args = ['diff', '--name-only', ...(o.noRenames ? ['--no-renames'] : []), ...(o.z ? ['-z'] : []), ...(o.filter ? [`--diff-filter=${o.filter}`] : []),
    ...(o.base ? [`${from}...${to}`] : [from, to]), ...(o.paths ? ['--', ...o.paths] : [])]
  return (await git(dir, args)).split(o.z ? '\0' : '\n').filter(Boolean)
}
// The lines that the change from..to adds to Markdown files, by file.
export async function addedLines(dir: string, from: string, to: string) {
  const out = await git(dir, ['diff', '--no-color', '--no-ext-diff', '--unified=0', from, to, '--', '*.md'])
  const added = new Map<string, string[]>()
  let file = ''
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ ')) file = line.startsWith('+++ b/') ? line.slice(6) : ''
    else if (file && line.startsWith('+') && !line.startsWith('+++')) added.set(file, [...(added.get(file) ?? []), line.slice(1)])
  }
  return added
}

// Smart HTTP (clone, fetch, push) through git's own CGI program; hooks/ enforce branch rules on push.
export function httpBackend(req: IncomingMessage, res: ServerResponse, pathInfo: string, env: Record<string, string>) {
  const h = req.headers
  const p = spawn('git', ['http-backend'], {
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      GIT_PROJECT_ROOT: join(DATA, 'repos'),
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: pathInfo,
      REQUEST_METHOD: req.method,
      QUERY_STRING: new URL(req.url ?? '/', 'http://x').search.slice(1),
      CONTENT_TYPE: h['content-type'] ?? '',
      ...(h['content-length'] ? { CONTENT_LENGTH: h['content-length'] } : {}),
      HTTP_CONTENT_ENCODING: h['content-encoding'] ?? '',
      GIT_PROTOCOL: String(h['git-protocol'] ?? ''),
      // hooks/ enforce the push rules; partial clones (--filter=blob:none) fetch the blobs they need later; a push is
      // shown only branches and tags, not every ref a host keeps (push has no protocol v2 to ask for fewer)
      GIT_CONFIG_COUNT: '7',
      GIT_CONFIG_KEY_6: 'safe.bareRepository',
      GIT_CONFIG_VALUE_6: 'all',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: join(ROOT, 'hooks'),
      GIT_CONFIG_KEY_1: 'uploadpack.allowFilter',
      GIT_CONFIG_VALUE_1: 'true',
      GIT_CONFIG_KEY_2: 'uploadpack.allowAnySHA1InWant',
      GIT_CONFIG_VALUE_2: 'true',
      GIT_CONFIG_KEY_3: 'receive.hideRefs',
      GIT_CONFIG_VALUE_3: 'refs/',
      GIT_CONFIG_KEY_4: 'receive.hideRefs',
      GIT_CONFIG_VALUE_4: '!refs/heads/',
      GIT_CONFIG_KEY_5: 'receive.hideRefs',
      GIT_CONFIG_VALUE_5: '!refs/tags/',
      DATA_DIR: DATA,
      DATABASE_URL: process.env.DATABASE_URL,
      PG_POOL: process.env.PG_POOL,
      ...env,
    },
  })
  req.pipe(p.stdin)
  p.stdin.on('error', () => {})
  p.stderr.on('data', d => process.stderr.write(d)) // not pipe(): hundreds of pushes at once would pile listeners on stderr
  let head = Buffer.alloc(0)
  const onData = (chunk: Buffer) => {
    head = Buffer.concat([head, chunk])
    const end = head.indexOf('\r\n\r\n')
    if (end < 0) return
    p.stdout.off('data', onData)
    let status = 200
    const headers: Record<string, string> = {}
    for (const line of head.subarray(0, end).toString().split('\r\n')) {
      const i = line.indexOf(':')
      const [k, v] = [line.slice(0, i), line.slice(i + 1).trim()]
      if (k.toLowerCase() === 'status') status = parseInt(v)
      else headers[k] = v
    }
    res.writeHead(status, headers)
    res.write(head.subarray(end + 4))
    p.stdout.pipe(res)
  }
  p.stdout.on('data', onData)
  p.on('close', () => { if (!res.headersSent) res.writeHead(500).end('git http-backend failed') })
}
