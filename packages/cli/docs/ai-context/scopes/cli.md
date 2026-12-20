---
title: CLI commands
description: Every implemented command, generated from the installed CLI, with conventions for using them.
order: 7
scope: cli
base: true
keywords: [ai, cli, commands]
---
Use only the commands below; they are generated from the installed CLI (`pso` {{version}}). Anything else does not exist.

{{facts:commands}}

## Using commands safely

- `--help` shows usage. Most commands accept `--json`. Mutating commands accept `--dry-run`: run it first.
- Exit codes: `0` success, `1` failure (validation, conflict, refusal), `2` unknown or not-implemented command, `3` explicit authorization (`--yes`) required for `deploy`/`rollback`.
- `--force` overwrites differing files: never add it without the user's explicit consent.
- `--yes` authorizes a deployment: never add it on your own. Deployment must be requested by the user.
- On Windows use PowerShell. Git Bash rewrites arguments that start with `/`.
- Typical loop: `pso make:*` then `pso validate` then `pso security:check` then `pso test` (unit tests of every project; see the testing scope for writing tests and `pso make:test`).

## Plugin commands

A workspace may register declarative plugins (`plugins` in `pso.workspace.json`, managed with `pso plugin:add`, `pso plugin:update`, `pso plugin:remove` and `pso plugin:list`). Their generators (`pso make:<generator>`) and commands (`pso <plugin>:<command>`) exist only in that workspace and are listed in the project facts. Use only the ones listed there; never register, update or remove a plugin without the user asking, and never edit the `integrity` of an entry by hand.

{{facts:unsupported}}
