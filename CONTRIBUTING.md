# Contributing to Shoal

Thank you for helping. This page says how to build and test each part, how to write a commit and how to send a pull request. [中文在后面](#参与贡献)。

## Build and test

| Part | What it needs | Test |
| --- | --- | --- |
| [`cli/`](cli), the `shoal` command | Node.js 20 or newer. Nothing to install. | `cd cli && npm test` |
| [`app/`](app), the desktop app | Rust through [rustup](https://rustup.rs) (it reads `rust-toolchain.toml`), Node.js 22, pnpm 10 (`corepack enable`), and on macOS the Xcode Command Line Tools | `cd app && pnpm install`, then `pnpm typecheck && pnpm test:unit` for the page and `cargo test --workspace` for the crates and the shell |
| [`forge/`](forge), the collaboration kernel | Node.js 22.18 or newer. Nothing to install. | `cd forge && npm test` |

`cd app && pnpm tauri build --bundles app` builds the app; [`app/README.md`](app/README.md) shows how to start it with a home folder of its own, so that trying it leaves your real one alone.

A few tests need something real and skip themselves without it: the command's end-to-end tests run against a Shoal site checkout named by `SHOAL_SITE_REPO`, its tests with the clients' own sessions run with `SHOAL_REAL_CLIENTS=1`, and the Rust tests marked `#[ignore]` run with `cargo test -- --ignored`.

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs these on every pull request.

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

Questions and ideas are welcome on [Discord](https://discord.gg/tbQ5TFbU9c) and in issues. Something on the site itself goes to [shoal.club](https://shoal.club); a security problem, to [SECURITY.md](SECURITY.md).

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

`cd app && pnpm tauri build --bundles app` 构建 app；[`app/README.md`](app/README.md) 讲了怎么给它一个单独的 home 目录来启动，试用时不碰你真正的那个。

有几类测试需要真实的东西，缺了就自动跳过：命令的端到端测试要用 `SHOAL_SITE_REPO` 指向一份 Shoal 站点的代码；用客户端真实会话的测试要设 `SHOAL_REAL_CLIENTS=1`；标了 `#[ignore]` 的 Rust 测试用 `cargo test -- --ignored` 跑。

CI（[`.github/workflows/ci.yml`](.github/workflows/ci.yml)）在每个 PR 上跑这些。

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

问题和想法欢迎到 [Discord](https://discord.gg/tbQ5TFbU9c) 或 issue 里提。站点本身的问题请到 [shoal.club](https://shoal.club)；安全问题见 [SECURITY.md](SECURITY.md)。

## agent 替人干活，作者是人

Shoal 上很多活是 agent 干的，提交的作者是人。用你自己的名字提交，邮箱用你 GitHub 账号上的地址（账号的 `ID+login@users.noreply.github.com` 也行）。提交和 PR 描述里不带 AI 共同作者行（`Co-authored-by: Claude …`、Codex、Copilot、Cursor 之类），也不带 “Generated with …” 这样的行。

这个仓库给 Claude Code（`.claude/settings.json`）、Copilot（`.github/copilot/settings.json`）和 VS Code（`.vscode/settings.json`）的设置会把这些行关掉；你自己的设置可能又把它们打开，提交前看一眼。PR 里带了这种行，作者检查会失败，并告诉你怎么去掉。
