# Changelog

All notable changes to this project are documented here.
Format loosely follows [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

### Added
- `benv ui` (aliases `benv dash`, `benv dashboard`): zero-dependency local web dashboard
  (`http://127.0.0.1:4545`) listing all instances grouped by project with live Docker status,
  clickable localhost port links, editor launcher, search/status filtering, and bulk parallel
  actions (`start`, `stop`, `rm`, `prune`) with live streaming output.
- `benv ls --all` (`-a`, optional `--json`): lists instances across all projects from any
  directory, grouped by project with live status.
- `benv ls` now shows a `PORTS` column with each instance's primary (app) host port, plus a
  `(+N)` count of the other mapped ports.
- `benv update` self-updates the tool: `git pull` (+ re-link) for clone installs, or prints
  the `npm i -g` command for npm installs.
- `benv open` now exports `BENV_PORT_OFFSET`/`BENV_NAME`/`BENV_PROJECT`/`BENV_DIR`/`BENV_REPO`
  into the shell/editor it launches, so per-instance tooling (e.g. a dev-server) can pick a
  port like `basePort + BENV_PORT_OFFSET` and avoid collisions across parallel instances.
- `benv rm` accepts several instance names and removes them in parallel (stack down + dir
  delete), prefixing each line of output with `[name]`. Unknown names abort before anything
  is removed.

### Documentation
- Skill (`skills/benv/SKILL.md`): added a "work INSIDE the instance" section warning that
  `benv up` does not change the caller's working directory, so agents/CLIs must redirect every
  file/command to `<DIR>/<repoSubdir>`; plus a note to create the branch from the correct base
  before `benv up` (it checks out an existing branch, it doesn't cut it from a chosen base).

## [0.2.0] — 2026-07-13

### Added
- Linux copy-on-write clones via `cp --reflink=auto` (Btrfs/XFS/ZFS); falls back to a full
  copy on other filesystems. Previously only macOS/APFS got CoW.

### Changed
- `benv open` with no editor flag now opens an interactive shell in the instance directory
  (subshell — `exit` to return) instead of falling back to a configured editor. Pass
  `--<editor>` to open an editor. The manifest `editor` field is no longer used.

## [0.1.0] — 2026-07-13

First release.

### Features
- Commands: `init`, `up`, `ls`, `open`, `ports`, `down`, `rm`, `prune`, `--version`.
- Copy-on-write workspace clones (`cp -c` on APFS; `rsync` fallback elsewhere).
- Docker Compose isolation: host-port offset + free-port allocation so instances never collide.
- **Shared DB mode (default)** — runs only `appServices` and joins the main stack's external
  networks, so the branch shares the main DB (untouched). **Isolated mode (`--isolated-db`)**
  runs the full stack with its own fresh volumes.
- Creates a new branch from the latest default branch (`main`/`master`) when the requested
  branch exists neither locally nor on origin.
- `postUp` provisioning hook (env: `BENV_DIR`/`BENV_REPO`/`BENV_NAME`/`BENV_PORT_OFFSET`/`BENV_PROJECT`).
- `benv open` accepts any `--<editor>` flag and runs `<editor> <dir>` in the foreground
  (e.g. `--code`, `--zed`, `--claude`); `--root` opens the whole workspace.
- Per-project `.benv.json` manifest; command-based (`up`/`down`) support for non-Docker stacks.
- `install.sh` also installs a Claude skill (`benv`) and `/benv` slash command into `~/.claude`.

### Security
- All external commands are invoked without a shell (explicit argv), removing command-injection
  risk from branch names, paths, and other inputs. Only manifest-authored `up`/`down`/`postUp`
  run in a shell (trusted config).
