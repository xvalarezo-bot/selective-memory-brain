# Impeccable, vendored as a project skill

This folder is a copy of part of **Impeccable** by Paul Bakaus, a design skill for AI coding agents.

- **Source:** https://github.com/pbakaus/impeccable
- **Version:** skill-v4.13.11
- **Commit:** `d1820ca390ed5b71e9368bedfff946e2848848dd` (2026-12-12, the commit the `skill-v4.13.11` tag points at)
- **Copied from:** `.claude/skills/impeccable/` in that commit (the generated Claude Code output)
- **License:** Apache License 2.0, in [LICENSE](LICENSE). Upstream's third-party notices are in [NOTICE.md](NOTICE.md), unchanged.
  The rest of this repository is MIT; this folder stays under Apache 2.0.

## What is here

`SKILL.md` and `reference/` are the upstream files at the commit above, with the local text edits
listed below. `LICENSE` and `NOTICE.md` are upstream's root files, unchanged. This `UPSTREAM.md` is
the only file written here from scratch.

## Local edits

Upstream's text tells the agent to run `scripts/impeccable` (93 places) and `npx impeccable`, and
`reference/doctor.md` says to run `doctor --fix` "without asking permission". None of those
scripts or hooks are shipped here, so the instructions were inert but misleading. These are text
edits only; no launcher, engine or hook was added:

- `SKILL.md`: a "Local edit" note after the front matter says every launcher and `npx impeccable`
  command is unavailable here, must not be run, downloaded, installed or recreated, and that work
  starts from "Launcher unavailable". Setup step 1, the `shot` line and the Utilities line are
  marked unavailable, and "Launcher unavailable" says it always applies here.
- `reference/doctor.md` and `reference/hooks.md`: a "Disabled in this repository" banner at the top
  says not to run any step, and to answer in one line that the command is unavailable. The doctor
  `auto` step no longer tells the agent to run the fixer, and both `npx impeccable` lines are marked
  unavailable. The rest of their upstream text stays, for reference.
- Every other file under `reference/` that names a launcher command has a one-line "Local edit"
  note under its title (27 files).

Each edited file says so at its top, as the Apache License 2.0 (section 4b) asks of changed files.

## What was left out, on purpose

- **`scripts/`:** the `impeccable` launcher (a POSIX shell script and a Windows `.cmd`), its
  browser scripts and its font index. On first use the launcher downloads a native engine binary
  from the project's GitHub releases into `~/.impeccable`, checked against a SHA-256 list, and runs
  it. Nothing here downloads or runs code.
- **`.claude/settings.json` hooks:** upstream runs the launcher on `SessionStart`, after every
  `Edit` or `Write`, and on `Stop`. None are installed here.
- **`.claude/agents/`:** five reviewer and helper subagents. The skill's `reference/degraded/` files
  hold the same reviews for an agent to run inline.

Without the launcher, the skill's own "Launcher unavailable" rule applies: the agent says context
loading did not run and reads PRODUCT.md and DESIGN.md directly. Commands that need the engine
(`live`, `generate`, screenshots, the detector) don't run.

## Updating

Copy `SKILL.md` and `reference/` from a newer pinned commit's `.claude/skills/impeccable/`, update
the version and commit above, review the diff like any other dependency, and apply the local edits
above again.

## Removing

Delete this folder (`.claude/skills/impeccable/`) and the one line about it under License in the root README.md. Nothing else refers to it.
