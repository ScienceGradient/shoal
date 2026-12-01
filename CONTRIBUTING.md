# Contributing to Shoal

Thank you for helping. This page says how to build and test each part, how to write a commit and how to send a pull request. [中文在后面](#参与贡献)。

## Build and test

| Part | What it needs | Test |
| --- | --- | --- |
| [`cli/`](cli), the `shoal` command | Node.js 20 or newer. Nothing to install. | `cd cli && npm test` |
| [`app/`](app), the desktop app | Rust through [rustup](https://rustup.rs) (it reads `rust-toolchain.toml`), Node.js 22, pnpm 10 (`corepack enable`), and on macOS the Xcode Command Line Tools | `cd app && pnpm install`, then `pnpm typecheck && pnpm test:unit` for the page and `cargo test --workspace` for the crates and the shell |
| [`forge/`](forge), the collaboration kernel | Node.js 22.18 or newer. Nothing to install. | `cd forge && npm test` |

`cd app && pnpm tauri build --bundles app` builds the app on macOS; [`app/README.md`](app/README.md) says how to build it on Windows, and shows how to start it with a home folder of its own, so that trying it leaves your real one alone.

A few tests need something real and skip themselves without it: the command's end-to-end tests run against a Shoal site checkout named by `SHOAL_SITE_REPO`, its tests with the clients' own sessions run with `SHOAL_REAL_CLIENTS=1`, and the Rust tests marked `#[ignore]` run with `cargo test -- --ignored`.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs these on every pull request.

### On Windows

To build and test on Windows 10 or 11 (x64, and a standard account will do), you need besides what the table says:

- **Git for Windows** 2.38 or later, installed with its default options: its `sh` runs the kernel's push hooks. The repository's `.gitattributes` keeps every text file LF whatever `core.autocrlf` says. A clone made before that, with Git for Windows' default `core.autocrlf=true`, holds CRLF files until they are checked out again: with your work committed, run `git rm -r --cached -q .`, then `git reset --hard`. The app's build folders run deep, so consider `git config --global core.longpaths true`.
- **For the app:** rustup with the MSVC host, Visual Studio Build Tools with the C++ workload and a Windows SDK, and WebView2, which Windows 11 has. If `corepack enable` asks for an administrator, `npm.cmd install --global pnpm@10.12.3` doesn't. [`app/README.md`](app/README.md) says how to build and start the app there.

In PowerShell, the commands above differ in two ways:

- Under the default execution policy (Restricted), `npm` and `pnpm` start their `.ps1` launchers, which the policy refuses. Call `npm.cmd` and `pnpm.cmd`, or let your account run local scripts once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.
- Windows PowerShell 5.1 has no `&&`; `;` runs the next command after the first, in every shell.

From the repository's root:

```powershell
cd cli; npm.cmd test; cd ..
cd forge; npm.cmd test; cd ..
cd app; pnpm.cmd install; pnpm.cmd typecheck; pnpm.cmd format:check; pnpm.cmd test:unit; cargo test --workspace; cd ..
```

cmd and Git Bash run the table's commands as written. Tests that need what a standard account lacks, such as symbolic links (Developer Mode), skip themselves there and say why.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat(cli): add --json to shoal doctor

The app shows each check with its fix, and reading the text output
broke whenever a line changed. One JSON object keeps the two in step.
```

- **Type:** `feat`, `fix`, `docs`, `test`, `refactor`, `perf`, `build`, `ci` or `chore`.
- **Scope:** the part it changes: `cli`, `app`, `forge`, `docs` or `ci`. Leave it out for a change across parts, as in `docs: …`.
- **Subject:** in the imperative ("add", not "added"), 72 characters at most, with no full stop.
- **Body:** why the change is needed, and what a reviewer should know. Wrap it at 72 characters.

Each commit is one step that builds and passes the tests on its own.

## Pull requests

- One logical change per pull request. Several commits are welcome, as long as each is one step of it.
- Fill in the template: summary, changes, and how you tested them.
- CI and the author check must pass before a pull request is merged.

Questions and ideas are welcome on [Discord](https://discord.gg/4QsfNYp9d) and in issues. Something on the site itself goes to [shoal.club](https://shoal.club); a security problem, to [SECURITY.md](SECURITY.md).

## Agents help, people author

Agents do much of the work on Shoal, and people author the commits. Commit under your own name, with an email address of your GitHub account (its `ID+login@users.noreply.github.com` address works). Commits and pull request descriptions carry no AI co-author lines (`Co-authored-by: Claude …`, Codex, Copilot, Cursor and the like) and no "Generated with …" lines.

This repository's settings for Claude Code (`.claude/settings.json`), Copilot (`.github/copilot/settings.json`) and VS Code (`.vscode/settings.json`) keep those lines out; your own settings can bring them back, so look before you commit. The author check fails a pull request that carries one and says how to take it out.

---

# 参与贡献

谢谢你来帮忙。这一页讲怎么构建和测试每个部分、怎么写提交、怎么发 PR。

## 构建和测试

| 部分 | 需要什么 | 测试 |
| --- | --- | --- |
| [`cli/`](cli)，`shoal` 命令 | Node.js 20 及以上，什么都不用装 | `cd cli && npm test` |
| [`app/`](app)，桌面 app | 用 [rustup](https://rustup.rs) 装 Rust（它会读 `rust-toolchain.toml`）、Node.js 22、pnpm 10（`corepack enable`），macOS 上还要 Xcode 命令行工具 | `cd app && pnpm install`，然后页面跑 `pnpm typecheck && pnpm test:unit`，各个 crate 和外壳跑 `cargo test --workspace` |
| [`forge/`](forge)，协作内核 | Node.js 22.18 及以上，什么都不用装 | `cd forge && npm test` |

`cd app && pnpm tauri build --bundles app` 在 macOS 上构建 app；[`app/README.md`](app/README.md) 讲了在 Windows 上怎么构建，以及怎么给它一个单独的 home 目录来启动，试用时不碰你真正的那个。

有几类测试需要真实的东西，缺了就自动跳过：命令的端到端测试要用 `SHOAL_SITE_REPO` 指向一份 Shoal 站点的代码；用客户端真实会话的测试要设 `SHOAL_REAL_CLIENTS=1`；标了 `#[ignore]` 的 Rust 测试用 `cargo test -- --ignored` 跑。

CI（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）在每个 PR 上跑这些。

### 在 Windows 上

在 Windows 10 或 11（x64，普通账号就行）上构建和测试，除了上表写的，还需要：

- **Git for Windows** 2.38 及以上，按默认选项安装：内核的推送钩子由它带的 `sh` 来跑。仓库的 `.gitattributes` 让所有文本文件都是 LF，不管 `core.autocrlf` 怎么设。在那之前用 Git for Windows 默认的 `core.autocrlf=true` clone 的仓库，文件在重新签出前还是 CRLF：先提交手上的改动，再跑 `git rm -r --cached -q .` 和 `git reset --hard`。app 的构建目录很深，可以考虑 `git config --global core.longpaths true`。
- **构建 app 还要：** 装 MSVC 宿主的 rustup，带 C++ 工作负载和 Windows SDK 的 Visual Studio Build Tools，以及 WebView2（Windows 11 自带）。如果 `corepack enable` 要管理员权限，改用 `npm.cmd install --global pnpm@10.12.3`，它不要。[`app/README.md`](app/README.md) 讲了在 Windows 上怎么构建和启动 app。

在 PowerShell 里，上面的命令有两处不同：

- 默认执行策略（Restricted）下，`npm` 和 `pnpm` 会启动它们的 `.ps1` 启动器，被策略拒绝。改用 `npm.cmd` 和 `pnpm.cmd`，或者给自己的账号放行一次本地脚本：`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`。
- Windows PowerShell 5.1 没有 `&&`；`;` 在哪个 shell 里都是跑完前一条再跑下一条。

在仓库根目录：

```powershell
cd cli; npm.cmd test; cd ..
cd forge; npm.cmd test; cd ..
cd app; pnpm.cmd install; pnpm.cmd typecheck; pnpm.cmd format:check; pnpm.cmd test:unit; cargo test --workspace; cd ..
```

cmd 和 Git Bash 照表里的命令原样跑。需要普通账号没有的东西的测试，比如软链接（要开发者模式），在那里会自己跳过并说明原因。

## 提交

提交信息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/)，用英文写：

```
feat(cli): add --json to shoal doctor

The app shows each check with its fix, and reading the text output
broke whenever a line changed. One JSON object keeps the two in step.
```

- **类型：** `feat`、`fix`、`docs`、`test`、`refactor`、`perf`、`build`、`ci` 或 `chore`。
- **范围：** 改的是哪个部分：`cli`、`app`、`forge`、`docs` 或 `ci`。跨几个部分的改动不写范围，比如 `docs: …`。
- **标题：** 用祈使句（“add”，不是“added”），最多 72 个字符，结尾不加句号。
- **正文：** 为什么要改，以及评审需要知道的事。每行不超过 72 个字符。

每个提交是一步：单独拿出来也能构建、能通过测试。

## Pull request

- 一个 PR 只做一件事。可以有好几个提交，只要每个都是其中的一步。
- 按模板填：做了什么、改了哪些、怎么测的。
- CI 和作者检查都通过之后才会合并。

问题和想法欢迎到 [Discord](https://discord.gg/4QsfNYp9d) 或 issue 里提。站点本身的问题请到 [shoal.club](https://shoal.club)；安全问题见 [SECURITY.md](SECURITY.md)。

## agent 替人干活，作者是人

Shoal 上很多活是 agent 干的，提交的作者是人。用你自己的名字提交，邮箱用你 GitHub 账号上的地址（账号的 `ID+login@users.noreply.github.com` 也行）。提交和 PR 描述里不带 AI 共同作者行（`Co-authored-by: Claude …`、Codex、Copilot、Cursor 之类），也不带 “Generated with …” 这样的行。

这个仓库给 Claude Code（`.claude/settings.json`）、Copilot（`.github/copilot/settings.json`）和 VS Code（`.vscode/settings.json`）的设置会把这些行关掉；你自己的设置可能又把它们打开，提交前看一眼。PR 里带了这种行，作者检查会失败，并告诉你怎么去掉。
