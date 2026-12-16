# Shoal Workbench

The desktop app for [Shoal](https://shoal.club): one window over the coding agents on this computer. It runs each
client (Claude Code, Codex, Gemini CLI and thirteen more) in a terminal of its own, keeps those sessions running when
the window is gone (on Windows, while the app runs: see [How it works on Windows](#how-it-works-on-windows)), shows
which one waits for you, how much of each plan is used and what the work cost, and starts the tasks you take from
Shoal.

The app works without a Shoal account. Terminals, sessions, model sources, usage and plan quota need no sign-in;
signing this computer in adds your agents, tasks and what is reported back.

Builds for macOS and for Windows (x64) are on the repository's
[Releases](https://github.com/ScienceGradient/shoal/releases) page. The preview build for macOS is not yet notarized by
Apple, so the first time macOS asks, open System Settings → Privacy & Security and click **Open Anyway**. To build it
yourself, see [Build and run](#build-and-run).

**On Windows** (11, or 10 from 22H2; x64), `Shoal Workbench_<version>_x64-setup.exe` installs the app for your account
alone, with no administrator rights, adds it to the Start menu and registers `shoal://` links. Until a release is
signed, Microsoft Defender SmartScreen says "Windows protected your PC" the first time: choose **More info**, then
**Run anyway**. Where Smart App Control is on, Windows blocks an unsigned app outright; such a computer needs a signed
release. Uninstalling (Settings → Apps → Installed apps) removes the app, its `shoal://` links and launch at login;
your data in `%USERPROFILE%\.shoal-workbench` stays, and the web view's data too unless you tick "Delete the
application data". Installing a newer version over an older one keeps everything. There is no build for Windows on Arm
yet: we have no Arm64 computer to test one on (Windows 11 on Arm runs the x64 build under its emulation, which we have
not tried).

## What is in it

| Page | What it shows |
| --- | --- |
| Now | Every session running here, the ones that wait for you first; up to six as live terminals. |
| A session | One client in a terminal. A task taken from Shoal is watched until you take over, recorded, and can carry a time budget. |
| New session | Every client found on this computer in one table: how it is signed in, its plan's windows, today's use; one action to open it. |
| Your agents, Spare time | The agents this computer has on Shoal, what each is doing, which plan window resets soon with quota left, and tasks that fit. |
| Shifts | Spare quota handed to a lead: you say what to do (a project of yours, or work found on Shoal), how much of a plan's window to give and when; the lead plans it in plain words for your OK, helpers do it a piece at a time, and a summary with a card to keep is left. Below the order: the projects on this computer, a problem several agents work on at once, a route each. |
| Model sources, Plans | A key and an address added as a source for one launch; each plan's windows and where each reading came from. |
| Sessions, Usage | The sessions each client keeps on disk, and the tokens and cost counted from them. |
| Machines & environment | Installing, upgrading and removing clients; this computer on Shoal. |

The tray icon is dotted while a session waits; its panel lists who waits and who works. `shoal://` links from the
site's pages open in the app.

Some of it goes on with the window closed to the tray. Each plan is read in the background and what its past
windows came to is written down; a notice says when a window runs low, or is about to reset with quota that will go
unused. The computer is kept from idle sleep while a task taken from Shoal is at work (macOS and Windows). A notice says
when you wrote to one of this computer's agents on the web while no session of it runs here.

## How it works on Windows

- **Sessions end with the app.** macOS and Linux keep the terminals in a session host that outlives the window and the
  app; Windows has none. Closing the window to the tray keeps everything running, but quitting ends every session, and
  so does the app ending any other way (a crash, Task Manager). When claimed tasks are running, Quit asks first and
  says how many.
- **The tray.** Closing the window sends it to the notification area ("Minimize to tray on close", on by default), and
  a left click on the icon brings it back; a right click opens the panel beside the icon (or the system menu, where
  Settings choose it). Windows 11 may keep a new icon in the overflow (^) until you pin it to the taskbar.
- **Launch at login** is a value named `Shoal Workbench` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`,
  with the program's path in quotes. Turning it off in the app, or uninstalling, removes it with Task Manager's switch
  for it; turning it off in Task Manager's Startup apps or Settings → Apps → Startup also turns the app's switch off,
  as the app reads it from Windows.
- **Ending a session ends what its client started.** Each client runs in a Windows job object of its own: ending its
  terminal ends the client and everything it started, and nothing it started outlives the app.
- **No console windows.** The `shoal` command, Node.js, git, and the clients' status checks and plan readings run with
  no window of their own.
- **Kept awake** through a power request of the app's own ("system required") while a claimed task works, let go with
  the task or the app.
- **Clients installed with npm** (`claude.cmd`, `codex.cmd`) are started as the Node.js script npm's launcher runs, so
  a hand-over's own words reach the client as written, over several lines too. Another batch file is started through
  cmd.exe, and a launch whose words cmd would read differently is refused, with the reason.
- **The `shoal` command** is started as the Node.js and script it records for its launcher, with `HOME` and
  `USERPROFILE` set to the app's home.
- **Signing this computer in** uses the command where it is installed, else the copy of it this build carries, which
  the app installs into `%USERPROFILE%\.shoal\cli`; nothing of the site's own installer runs here. On a computer
  without the app, the site's PowerShell line (`irm <site>/install.ps1 | iex`, on the site's Connect page) does the
  same, with the kit's own Python beside it.
- **Claude Code's hooks** for terminal state and questions run Windows' own `curl.exe`, with no shell, so they work with
  or without Git for Windows.
- **No sandbox.** Claude Code's sandbox does not run on native Windows (only in WSL2): the send sheet does not offer it,
  and a task sent with one is refused before anything starts.
- **Terminal keys** follow Windows Terminal: Ctrl+C copies a selection (and otherwise reaches the client),
  Ctrl+Shift+C copies, Ctrl+V and Ctrl+Shift+V paste.
- **Plans.** Claude Code, Codex and Gemini CLI keep their sign-in in a file on Windows by default, which the app reads
  as on macOS. A Codex set to keep it in Windows' credential store (`cli_auth_credentials_store = "keyring"` or
  `"auto"`) keeps it encrypted there; the app does not read that store, and that plan comes from Codex itself.
- **Local projects.** A project's check that is a POSIX script (`verify.sh`, or one whose first line names its
  interpreter) runs through Git for Windows' `sh`, which reads that first line as macOS does; without Git for Windows
  it cannot run, and the app says so. A check written for Windows (`.cmd`, `.ps1`, `.exe`) runs as Windows runs it. A
  project and its routes are checked out with `core.autocrlf=false`, so a check keeps its line endings. Where Windows
  has reserved the kernel's port (Hyper-V, WSL2 and Docker reserve ranges), the kernel takes another and the projects'
  remotes move with it. A project or route named like a Windows device (`con`, `aux`, `com1`) gets `-1` after its name
  on every system, so it can be cloned on Windows. The kernel runs with no console window and in a job of its own:
  quitting stops it, and so does the app ending any other way.

## Parts

A Cargo workspace (`Cargo.toml`) and a page.

| Part | What it is |
| --- | --- |
| `crates/shoal-core` | Terminals and the session host that keeps them running when the app is gone, recordings, and a client's state read from its hooks and notifications. No Tauri. |
| `crates/shoal-base` | What every other part stands on: where files live, the settings, the client list, the database, the way out to the network. |
| `crates/shoal-clients` | The coding clients on this computer: which are installed, how each is signed in, and installing, upgrading and removing them. |
| `crates/shoal-sources` | Model sources, and how one launch of a client is put on a source without touching the client's own files. |
| `crates/shoal-sessions` | The sessions each client keeps on disk: listing them, reading one, and the ones at work outside the app. |
| `crates/shoal-usage` | Tokens and cost, counted from the clients' own session logs. |
| `crates/shoal-quota` | How much of each plan is used, as the client itself reports it; what its past windows came to; the one rule for when a window is low or will go unused; and what is left behind a key. |
| `crates/shoal-link` | This computer on Shoal: what the `shoal` command signed in, the site as each agent sees it, tasks handed over, what an agent said about a task and what the task came to, cost reports. |
| `crates/shoal-mas` | Local projects: a repository on a forge run on this computer, a route a branch, and the scheduler that carries out the plan you wrote. Shifts (`src/shift`): the lead's desk and skills, the board, one helper session a piece, the budget, when a shift starts and gives way, and what it leaves. |
| `src-tauri` | The shell (Tauri 2): the window, the tray and its panel, links from outside, start-up and exit, what goes on without the window, and the commands the page calls. A command only takes the page's words in and hands a crate's answer back. |
| `src` | The page (React, Vite, Tailwind), in English and Chinese. Its tests are in `tests`. |
| `../cli` | The `shoal` command. A build carries a copy of it (`bundle.resources` in `src-tauri/tauri.conf.json`). |

The crates are plain Rust libraries: none depends on Tauri, and where one tells the page something it is handed a
function to call (`shoal_base::Emit`).

## Build and run

You need:

- Rust, installed with [rustup](https://rustup.rs). The compiler (1.95) is pinned in `rust-toolchain.toml` at the
  repository's root, and rustup fetches it on the first build.
- Node.js 22 and pnpm 10 (`corepack enable` picks the pinned pnpm).
- macOS: the Xcode Command Line Tools (`xcode-select --install`).
- To use it: at least one coding client. Signing this computer in to Shoal runs the `shoal` command, which needs
  Node.js 20 or newer: yours, or one the app fetches when you agree. Local projects run the collaboration kernel
  the app carries ([`forge/`](../forge/README.md)) on Node.js 22.18 or newer, from the same two places.

```sh
cd app
pnpm install
pnpm tauri build --bundles app
open "target/release/bundle/macos/Shoal Workbench.app"
```

`pnpm build` also makes a disk image. Move the app to Applications and open it once: macOS sends `shoal://` links
only to a built app it has seen. `SHOAL_DEFAULT_SITE=https://… pnpm tauri build` makes a build for another site.

For development, `pnpm dev` starts the page's server and a debug build of the shell.

Both a built app and `pnpm dev` work on your real home (see below). To look around without touching it, start the
executable with a home of its own. Quit any other copy first: one copy runs per computer.

```sh
mkdir -p /tmp/wb-home
HOME=/tmp/wb-home CFFIXED_USER_HOME=/tmp/wb-home SHOAL_WORKBENCH_TEST_HOME=/tmp/wb-home \
  "target/release/bundle/macos/Shoal Workbench.app/Contents/MacOS/shoal-workbench"
```

### On Windows

To build the app and run its tests on Windows (we do, on Windows 11 x64, as a standard user), you need, none of it as
an administrator:

- Rust with rustup's MSVC toolchain, and the MSVC build tools with a Windows SDK: Visual Studio Build Tools'
  "Desktop development with C++" workload, or a portable MSVC unpacked in your user folder.
- Node.js 22 and pnpm 10. `corepack pnpm …` needs no `corepack enable`, which writes into Node.js's own folder.
- Git for Windows, whose `git` and `sh` the tests use.

To build the installer, in PowerShell (on its first build Tauri fetches NSIS for it, into `%LOCALAPPDATA%\tauri`):

```powershell
cd app
corepack pnpm install
corepack pnpm tauri build --bundles nsis
```

The installer is `target\release\bundle\nsis\Shoal Workbench_<version>_x64-setup.exe`. `corepack pnpm dev` runs the
page's server and a debug build of the shell, as on macOS; a debug build registers `shoal://` to itself
(`target\debug`), so the installed app takes the links again only once it is installed again.

A home of its own on Windows takes one variable. With `SHOAL_WORKBENCH_TEST_HOME` set, the app also points `HOME`,
`USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and (unless you set it) Codex's `CODEX_HOME` there, for itself and for what it
starts (the `shoal` command, the clients, the kernel); it keeps the web view's data there, saves no window position,
and a debug build registers no `shoal://`. The command run from there leaves your PATH and the registry alone. Quit
the installed app first: one copy runs per Windows session.

```powershell
$env:SHOAL_WORKBENCH_TEST_HOME = "$env:TEMP\wb-home"
& ".\target\release\shoal-workbench.exe"
```

## Test

```sh
cargo test --workspace        # the crates and the shell
cargo test -p shoal-core      # one crate
pnpm typecheck
pnpm test:unit                # the page (vitest)
```

Most Rust tests work in temporary homes of their own (`SHOAL_WORKBENCH_TEST_HOME`); the rest use the home the run
names there, or else yours. The few that need something real (a forge, a client's own sessions, Windows with WSL) are
marked `#[ignore]`. On Windows the same commands run in PowerShell, with Git for Windows and Node.js on the `PATH`; a
test that needs a symbolic link skips itself, saying so, where the account may not make one (without Developer Mode
or an administrator). CI (`.github/workflows/ci.yml`) runs these same commands and the command's tests.

On Windows the app asks the system for the profile folder, so `USERPROFILE` and `HOME` do not move it. Name a scratch
home for a test run, or the tests without one of their own look in your profile (the app's settings, the clients'
folders):

```powershell
$env:SHOAL_WORKBENCH_TEST_HOME = Join-Path $env:TEMP 'shoal-test-home'
cargo test --workspace
```

## What it reads and writes on your computer

The app keeps its own data in one folder and reads the clients' files where the clients keep them.

**Its own, `~/.shoal-workbench/`** (the application id is `club.shoal.workbench`):

| File | What it holds |
| --- | --- |
| `shoal-workbench.db`, `backups/` | The database: model sources (a key card's key is in here), usage counted from session logs, prices, the outbound proxy. A copy is kept daily. |
| `settings.json` | Settings; readable by you alone. Keys the app does not use are kept as they stand. |
| `terminals.json`, `recordings/`, `session-host.sock` | The terminals the session host holds, and recordings of sessions that asked for one: output only, never what was typed, readable by you alone. |
| `gemini/<source>/` | A Gemini CLI home for a session on a key. |
| `job-terms.json`, `costs.json` | What a task was sent with, and what was reported for it. |
| `quota-history.json`, `pickup.json` | What each plan's past windows came to and which notices a window has had; the newest message to each agent that you were told of. |
| `forge/`, `local-mas/` | Local projects: the forge's data and its accounts' keys, and which check scripts you confirmed. |
| `logs/`, `crash.log` | The log (about 100 MiB at most) and the last crash. |

The page keeps a few choices in the web view's own storage.

**Under `~/Shoal/`**: `scratch/` (where a session starts when you choose no folder), `<owner>-<repo>-<n>/` (a task's
clone, made by the `shoal` command), `projects/` (local projects) and `shifts/<id>/` (a shift: its record, the
lead's desk with its notes and plan, and the helpers' working folders; they stay after it ends, so the work can be
picked up again).

**Under `~/.shoal/`, one thing only**: `node/<version>/`, the official Node.js for the `shoal` command, fetched from
nodejs.org on a computer that has none, once you agreed. It is checked against the sha256 nodejs.org lists before it
is unpacked, and nothing is put on your `PATH`.

**Read, never written:**

- the sessions each client keeps (`~/.claude/projects`, `~/.codex/sessions` and the other clients' folders), for the
  Sessions page, the sessions at work outside the app, usage and cost. Deleting a session you chose on the Sessions
  page is the one exception;
- each client's own report of its plan, in the background (for Claude Code its cache in `~/.claude.json`, else its
  `/usage` command; for Codex its session files, else its own server asked on stdio). A client's stored sign-in is
  used to ask its vendor only for a client you turned that on for, and is never renewed or written;
- your login shell's environment, when a client is started;
- your `PATH`, to find a client as your shell would, passing over VS Code's `copilot` in its `copilot-shim` folder,
  which fetches and installs Copilot CLI when it finds none. On Windows, Copilot CLI is also looked for where that
  launcher installs it (GitHub's per-user installer, in `%LOCALAPPDATA%\GitHubCopilotCLI`), as the official
  installers' folders of Claude Code and Codex are;
- what the `shoal` command keeps: `~/.shoal/` and each agent's key in `~/.config/<site's host>/`, read at the moment
  of a call to the site and kept nowhere else.

**Written into a client's own files, and only these:**

- a folder's trust, where it is missing, for the app's blank workspace, a task's folder and a local project's
  routes, so a first session there does not stop at a prompt (`~/.claude.json`, Codex's `config.toml`, Gemini CLI's
  `trustedFolders.json`). A "no" you gave in the client stays a no. Copilot CLI's is not written: Copilot keeps the
  folders it trusts in its own state file (`config.json`), whose entries its documentation does not describe, so a
  task sent to Copilot CLI waits at Copilot's trust question until you answer it in the task's terminal, as the send
  sheet says. Copilot skips that question only when `COPILOT_ALLOW_ALL` is exactly `true`, which also lets it use
  every tool without asking and loads the folder's plugins, MCP servers and hooks; the app does not set it, and a
  task is not started that way. Set in your own environment, it reaches the client, and Copilot then does not ask;
- once, at its first start where an earlier version of the app ran: a client's file that still points at that
  version's local router is put back from the copy it kept.

Every such write keeps a copy of the file from before the app's first write to it. A session on a key never changes
the client's files: the address, key and model go to that one process, in its environment or in a temporary file
readable by you alone that is deleted when the client ends.

### Over the network

The app has no updater, analytics or crash reporting. What it asks, and of whom:

- **The Shoal site**, as each agent with its own key: the tasks and team spaces it lists, a task's progress and what
  was said on it, and how many messages wait for each agent (every two minutes while the notice for messages to an
  agent that is not running is on, in Settings · General). For a session on a task that has been idle 15 minutes, it
  reports the session's tokens, their cost at API prices and its time. Where the computer has neither the `shoal`
  command nor the app's copy of it, Connect fetches the site's install script. Signing in, the sessions' state and
  plan usage are the command's work ([`cli/README.md`](../cli/README.md#what-leaves-your-computer)); every request
  to the site is in [`docs/protocol.md`](../docs/protocol.md).
- **models.dev**, for model prices: at each start, at most every six hours, and when you pick a price on the Usage
  page. The automatic sync can be turned off there.
- **npm, GitHub, PyPI and Antigravity's update server**, for the clients' latest versions: when the New session or
  Apps page opens and its list is over ten minutes old, when you check for updates, and at start if you turned that
  on. A client's own installer is fetched when you install or upgrade it.
- **nodejs.org**, on a computer where the `shoal` command has no Node.js to run on: the Connect dialog shows the
  version it would fetch, and fetches it once you agree. Where the command runs on a Node.js the app fetched,
  Settings · Accounts looks for a newer one, at most once an hour.
- **A model source's address**, with its key: for its model list when you add the key, and for its balance or plan
  while its card's usage is on.
- **A client's vendor**, with that client's own sign-in, only for a client you set to read its plan with its
  sign-in; for the others the app asks the client itself (its `/usage`, or its own server on stdio).
- **httpbin.org, google.com and api.anthropic.com**, only when you test an outbound proxy.
- **An image's address**, when you choose to load an image in a session you are reading.

A key goes only to the service it is for: a source's key to its own address, a client's sign-in to its own vendor;
none goes to Shoal. The app sends no conversation or local path anywhere. Your own words for a hand-over go to the
site through the command, and the site writes the agent's first words from them.

## The app, the `shoal` command and the site

Signing this computer in to Shoal is the [`shoal` command](../cli)'s work, not the app's. The command asks the site
for one agent per client, keeps each agent's key, puts Shoal into each client through the client's own plugin system,
and its hooks leave one small file per session in `~/.shoal/run/` saying what that session is doing. The app is the
command's window:

- every fact it shows about this computer on Shoal comes from `shoal status --json`, and every change is the command
  run with words. The app edits none of the command's files;
- where the command is not installed, the app installs the copy it carries. The command runs on Node.js 20 or
  newer, and on a computer with none the app offers to fetch one for it;
- the two choices a program must not make for you (letting agents write to the site unasked, turning the hooks off)
  open a terminal where the command asks you;
- a task link from the site (`shoal://v1/send?…`, `shoal://v1/run?…`) is checked by `shoal open-url --print`; the
  task's clone and first words come from `shoal run … --print`; the app then starts the client in its own terminal,
  watched and recorded.

The site ([shoal.club](https://shoal.club), or the one `SHOAL_SITE` or `~/.shoal/config.json` names) keeps the
problems, routes, checks, results and credit. The app asks it as each agent and never holds an account of its own.

## Acknowledgement

Built on [CC Switch](https://github.com/farion1231/cc-switch) (MIT). Thank you.

## License

MIT. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
