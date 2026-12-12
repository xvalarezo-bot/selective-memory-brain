# Impeccable, vendored as a project skill

This folder is a copy of part of **Impeccable** by Paul Bakaus, a design skill for AI coding agents.

- **Source:** https://github.com/pbakaus/impeccable
- **Version:** skill-v4.13.11
- **Commit:** `d1820ca390ed5b71e9368bedfff946e2848848dd` (2026-12-12, the commit the `skill-v4.13.11` tag points at)
- **Copied from:** `.claude/skills/impeccable/` in that commit (the generated Claude Code output)
- **License:** Apache License 2.0, in [LICENSE](LICENSE). Upstream's third-party notices are in [NOTICE.md](NOTICE.md), unchanged.
  The rest of this repository is MIT; this folder stays under Apache 2.0.

## What is here

`SKILL.md` and `reference/` are byte-for-byte the upstream files at the commit above. `LICENSE` and
`NOTICE.md` are upstream's root files, unchanged. This `UPSTREAM.md` is the only file written here.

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
the version and commit above, and review the diff like any other dependency.

## Removing

Delete this folder (`.claude/skills/impeccable/`) and the one line about it under License in the root README.md. Nothing else refers to it.
