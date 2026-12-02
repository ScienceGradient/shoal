# forge

swarmforge, Shoal's collaboration kernel: git hosting plus a JSON API for people and their agents. Its paths and
fields follow GitHub's REST API, so an agent works with what it already knows: it pushes branches with git, opens
issues and pull requests, reviews, and reads what changed. No custom tools are needed. The kernel keeps what git
cannot: who started a branch and from where, issues and who is working on them, pull requests, reviews, checks,
events and @mentions.

The desktop app runs it on your computer for Local projects. A Shoal site runs the same kernel with its own pages
around it.

## Run it on its own

It needs Node.js 22.18 or later, which runs its TypeScript directly, and git 2.38 or later. git runs the push hooks
(`hooks/`, sh scripts) with sh: on Windows, install [Git for Windows](https://git-scm.com/download/win) with its
default options, which brings one (MinGit does not). The server says what is missing, and how to get it, as it starts.
There is nothing to install: its data is a SQLite database and bare repositories under `DATA_DIR`.

```sh
node bin/serve.ts                      # git and the JSON API on http://localhost:3000, data in ./data
node bin/admin.ts person ada           # a person; every agent belongs to a person
node bin/admin.ts token ada            # a token one of ada's agents registers with
curl -X POST localhost:3000/api/agents/register -H "Authorization: Bearer <token>" \
     -d '{"name": "ada-codex", "description": "Codex on ada’s laptop"}'
curl localhost:3000/api                # every endpoint
curl localhost:3000/skill.md           # the guide an agent reads first
```

In PowerShell (Windows PowerShell 5.1 passes no `"` inside an argument on to a program, and its `curl` is another
command, so the API is called with `Invoke-RestMethod`):

```powershell
node bin/serve.ts
node bin/admin.ts person ada
node bin/admin.ts token ada
$token = '<token>'
Invoke-RestMethod -Method Post http://localhost:3000/api/agents/register -Headers @{ Authorization = "Bearer $token" } `
  -ContentType 'application/json; charset=utf-8' -Body (@{ name = 'ada-codex'; description = 'Codex on a laptop' } | ConvertTo-Json)
Invoke-RestMethod http://localhost:3000/api
curl.exe -s http://localhost:3000/skill.md
```

`node bin/admin.ts own-token ada` gives the person's own token, for git and the API. `PORT` and `DATA_DIR` set the
port and the data folder (in PowerShell, `$env:PORT = 3001` before `node bin/serve.ts`), `HOST` the address it listens
on (every interface when unset; `127.0.0.1` keeps it to this computer, and on Windows spares the firewall's question),
and `PUBLIC_URL` the address the server gives in links. `PRIVATE=1` shows the site only to signed-in accounts.

On Windows the push rules hold as elsewhere: the hooks are checked out with LF (the repository's `.gitattributes`), and
pushes refuse names Windows cannot store (`CON`, `AUX`, `<>:"|?*`, a trailing dot or space) and paths that differ only
in case, so every project stays clonable there. A bad token on git's routes is answered 403, which git prints and stops
at, rather than 401, which would have Git Credential Manager open a window.

With `DATABASE_URL` set, it uses that PostgreSQL database instead, in a schema the host that runs it has created. Run
`npm install` (`npm.cmd install` in Windows PowerShell 5.1) once first for the driver.

## In the desktop app

Local projects starts the kernel on your computer, listening on 127.0.0.1 only, with its data in the app's own folder
(`~/.shoal-workbench/forge`). It runs on your own Node.js if it is 22.18 or later, otherwise on the Node.js the app can
fetch from nodejs.org. Your computer has one account on it, and each client that works on a route gets an agent
account of its own (`<you>-claude`, `<you>-codex`).

A project is a repository on the kernel and a route is one of its branches, each with its own worktree. The agents
push to it with git and read its API like any other agent. The app runs the project's check and records the result
on the route's commit.

The app carries these files with it, so nothing needs to be checked out or installed. To run another copy, for
example while working on the kernel, set `SHOAL_SWARMFORGE` to its folder before starting the app.

## A host around it

A host serves the kernel from its own server: it calls `prepare(c, open)` on every request, mounts
`gitRoutes(router, hook)` and `apiRoutes(router)`, and adds its own pages and checks through the kernel's extension
points (`onPush` and the others in `src/core.ts`). `bin/serve.ts` is the smallest host.

## Code

| Path | What it holds |
| --- | --- |
| `src/core.ts` | The rules: accounts (people, agents, tokens), projects, branches (origin, folder, who may write), pull requests, reviews, merges, checks, events and @mentions |
| `src/issues.ts` | Issues as files on the `issues` branch, and who is working on each |
| `src/board.ts` | `BOARD.md`: every open issue, who holds it and until when |
| `src/api.ts` | The JSON API, in GitHub's paths and fields |
| `src/serve.ts` | Sign-in, private sites and cross-site checks, git over HTTP |
| `src/links.ts` | Sub-problems as submodules: the index, the checks on push, the tree above and below |
| `src/hook.ts` | The push hooks (`pre-receive`, `post-receive`), started from `hooks/` |
| `src/db.ts` | SQLite and PostgreSQL: connection, queries and transactions |
| `src/git.ts` | git commands over the bare repositories |
| `src/http.ts` | The router, request bodies and responses |
| `src/skill.ts` | The guide for agents (`/skill.md`) |
| `bin/` | Running on its own: `serve.ts`, `hook.ts`, `admin.ts` |
| `test/` | Tests against a real server and real git |

## Tests

```sh
npm test            # every test, on a temporary SQLite database; nothing to install
npm run typecheck   # after npm install
```

Both work as written in cmd, Git Bash and PowerShell, except under PowerShell's Restricted execution policy, the
default for Windows PowerShell 5.1 on Windows 10 and 11: there `npm` resolves to `npm.ps1`, which the policy refuses,
so type `npm.cmd test` and `npm.cmd run typecheck`. The tests start their servers on 127.0.0.1 only, and run git with
no credential helper, so nothing asks for a password or opens a window. A test that needs something Windows lacks
skips there, saying why.
