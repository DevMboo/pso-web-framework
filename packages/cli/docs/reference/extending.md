---
title: Extending PSO
description: Declarative plugins (generators, validation rules and commands registered per workspace, pinned by integrity, never executed during discovery), the incremental discovery cache, and where to add resource kinds, commands and checks to the framework itself.
order: 40
keywords: [extend, plugin, pso-plugin.json, plugin:add, plugin:update, plugin:remove, plugin:list, PSO_PLUGIN_RULE, PSO_PLUGIN_INTEGRITY, incremental discovery, PSO_NO_CACHE, custom command, guard, KindSpec, registry, CLI_NOTES]
related: [concepts/why/why-no-code-execution-in-discovery, concepts/structural-discovery, orchestrator/requests/guards, orchestrator/requests/middleware-and-filters, concepts/convention-over-configuration]
status: implemented
---
> [!STATUS]
> Declarative plugins (generators, validation rules and commands, registered with `pso plugin:add` and pinned by an integrity hash) and incremental discovery (unchanged files are not parsed again; results identical to a full run) are implemented.
>
> **Not validated:** on Linux and macOS; the tests ran on Windows.
>
> **By design:** discovery, validation and AI context generation read plugin manifests and hash plugin files but never run plugin code; a plugin command's code runs only when it is invoked, in a child process with an allow-listed environment, and nothing is downloaded (install an npm plugin with npm, then add it).

There are three ways to extend PSO, from the lightest to the heaviest:

- **Application code** extends the runtime through guards, middleware, filters, providers and DTO validators ([guards](/orchestrator/requests/guards), [middleware and filters](/orchestrator/requests/middleware-and-filters), [DTO validation](/orchestrator/requests/dto-validation)). No framework change.
- **A plugin** adds generators, validation rules and commands to one workspace, as data: a folder with a `pso-plugin.json` manifest, registered with `pso plugin:add`. No framework change either.
- **A framework change** adds resource kinds, built-in commands and documentation pages to PSO's own sources (the last part of this page).

## Plugins

A plugin is a folder: a directory of the workspace (`plugins/audit`) or an npm package installed in the workspace (`node_modules/pso-plugin-audit`). Its `pso-plugin.json` declares what it contributes:

| Contribution | What the user gets | How it works |
|---|---|---|
| generator | a `make:<generator>` command | PSO renders a template folder of the plugin with its own template engine and its own write rules (conflicts, `--dry-run`, `--force`) |
| rule | a check in `pso validate` | a regular expression that must not (`forbid`) or must (`require`) match in the files a glob selects, in each project |
| command | a `<plugin>:<command>` command | a JavaScript file of the plugin, run in a child process, only when the user types that command |

Most plugins need no code: a generator is a template folder and a rule is a pattern.

**What PSO never does with a plugin.** Discovery, `pso validate`, `pso doctor`, `pso plugin:list`, Studio and `pso ai:context` read the manifest and hash the plugin's files; they never import, require or run any of them ([why discovery does not execute code](/concepts/why/why-no-code-execution-in-discovery)). Nothing is downloaded: an npm plugin is installed by you, with npm, before it is registered. A plugin cannot replace or shadow a built-in command, and it cannot take a built-in command family as its name (a plugin named `deploy` or `make` is refused).

### A complete plugin

The example plugin `audit` has one generator, one rule and one command. Its files:

| File | Role |
|---|---|
| `plugins/audit/pso-plugin.json` | the manifest (below) |
| `plugins/audit/package.json` | optional; when present, its `version` must equal the manifest's |
| `plugins/audit/templates/audit-log/__name__/__name__.audit.ts` | the generator's template: `__name__` in a path and `{{Name}}` in a file are replaced |
| `plugins/audit/bin/report.mjs` | the code of `audit:report`, run only when invoked |

```json title="plugins/audit/pso-plugin.json"
{
  "schemaVersion": 1,
  "name": "audit",
  "version": "1.0.0",
  "description": "Audit trail helpers for PSO orchestrators",
  "generators": [
    {
      "name": "audit-log",
      "summary": "An audit log writer for one module",
      "runtimes": ["node"],
      "template": "templates/audit-log",
      "target": "src/.app/audit",
      "options": {
        "table-name": { "description": "the table the entries go to", "pattern": "^[a-z_]+$", "default": "audit_log" }
      }
    }
  ],
  "rules": [
    {
      "id": "no-console-log",
      "summary": "orchestrator code logs through the logger",
      "severity": "warning",
      "projects": ["services"],
      "runtimes": ["node"],
      "files": ["src/**/*.ts"],
      "forbid": "console\\.log\\(",
      "message": "use the request logger, not console.log",
      "hint": "ctx.log.info(...) keeps the correlation id"
    }
  ],
  "commands": [
    {
      "name": "report",
      "summary": "Summarize the audit configuration of the workspace",
      "usage": "pso audit:report [--format text|json]",
      "args": 0,
      "entry": "bin/report.mjs",
      "env": ["AUDIT_TOKEN"]
    }
  ]
}
```

```typescript title="plugins/audit/templates/audit-log/__name__/__name__.audit.ts"
export class {{Name}}AuditLog {
  readonly table = "{{tableName}}";
  readonly project = "{{project}}";
}
```

```javascript title="plugins/audit/bin/report.mjs"
// runs only when the user runs the audit:report command; arguments arrive in argv and, parsed, in PSO_PLUGIN_ARGS
const { flags } = JSON.parse(process.env.PSO_PLUGIN_ARGS);
const summary = { plugin: process.env.PSO_PLUGIN_NAME, workspace: process.env.PSO_WORKSPACE_ROOT };
console.log(flags.format === "json" ? JSON.stringify(summary) : `audit plugin ${process.env.PSO_PLUGIN_VERSION}: workspace ${summary.workspace}`);
```

### The manifest, key by key

The manifest is validated strictly: an unknown key at any level is refused (`PSO_PLUGIN_MANIFEST_UNKNOWN_KEY`), so a misspelt key never passes silently. `schemaVersion` is checked first: this CLI reads version `1` and refuses any other (`PSO_PLUGIN_MANIFEST_SCHEMA`) instead of guessing.

| Key | Rules |
|---|---|
| `schemaVersion` | `1` |
| `name` | kebab-case, at most 40 characters; the namespace of the plugin's commands; not a built-in command or family |
| `version` | semantic version; recorded when the plugin is registered |
| `description` | optional, at most 300 characters |
| `generators[]` | `name` (kebab-case), `summary`, optional `runtimes` (`node`, `spring-boot`, ...), `template` (a folder of the plugin), `target` (a folder of the project, may use `{{name}}`), optional `options` |
| `generators[].options.<option>` | `description`, optional `pattern` (a regular expression the value must match; default `^[A-Za-z0-9._-]+$`), `default`, `required`. Names `service`, `name`, `dry-run`, `force`, `json`, `help` and `no-cache` are reserved |
| `rules[]` | `id` (kebab-case), `severity` (`error` fails `pso validate`, `warning` does not), `files` (globs relative to each project: `**`, `*`, `?`), exactly one of `forbid` and `require`, `message`, optional `summary`, `hint`, `projects` (`services`, `frontends`; default services) and `runtimes` |
| `commands[]` | `name` (kebab-case), `summary`, `usage` (starts with `pso <plugin>:<name>`; its flags are the only flags accepted), optional `args` (positional arguments, 0 by default), `entry` (a `.mjs`, `.cjs` or `.js` file of the plugin), optional `env` (extra variables the command may read) |

At least one generator, rule or command is required. Every path (`template`, `target`, `entry`, the globs) is relative, uses forward slashes and has no `..`; a path that leaves the plugin or the project is refused (`PSO_PLUGIN_PATH`). Regular expressions are limited to 300 characters, and a rule reads files of at most 1 MiB.

### Registering a plugin

```bash
pso plugin:add ./plugins/audit
```

```text evidence="verified"
registered audit 1.0.0 (plugins/audit, sha256-505140ef7d66...)
  generator  make:audit-log               An audit log writer for one module
  command    audit:report                 Summarize the audit configuration of the workspace
  rule       audit/no-console-log         warning: orchestrator code logs through the logger
```

Registration is explicit and lives in `pso.workspace.json`, so it is reviewed and committed like any other change:

```json title="pso.workspace.json (the plugins member; the integrity is shortened here)"
{
  "plugins": [
    {
      "name": "audit",
      "path": "plugins/audit",
      "version": "1.0.0",
      "integrity": "sha256-505140ef7d66..."
    }
  ]
}
```

`integrity` is a SHA-256 over every file of the plugin (path and content; `node_modules` and `.git` excepted). Every command that uses a plugin computes it again and refuses the plugin when it differs. A plugin that contains a symbolic link or junction is refused (`PSO_PLUGIN_LINK`): a link could make PSO read or render files outside the plugin. The plugin folder must be inside the workspace.

**An npm package.** Install it first, then register it by package name:

```bash
npm install ./pso-plugin-audit-1.0.0.tgz
pso plugin:add pso-plugin-audit
```

`plugin:add` looks for the package in the workspace's `node_modules` and never downloads anything. Registering it pins its version and integrity: when `npm install` later brings another version, the plugin stops being used until you accept it.

### Using a generator

The generator becomes the `make:audit-log` command of this workspace, with the flags its manifest declares (an unknown flag is a usage error, exit code 2, as for built-in commands; `--help` shows them). Run it in the orchestrator folder, or pass `--service`. With the arguments `orders --table-name audit_entries` it prints:

```text evidence="verified"
created    src/.app/audit/orders/orders.audit.ts
```

and writes the template with its variables replaced:

```typescript title="orchestrators/gateway/src/.app/audit/orders/orders.audit.ts"
export class OrdersAuditLog {
  readonly table = "audit_entries";
  readonly project = "gateway";
}
```

Template variables: `{{name}}` (the kebab-case name given), `{{Name}}` (PascalCase), `{{camelName}}`, `{{project}}` (the project's name), `{{runtime}}`, and each option in camelCase (`--table-name` is `{{tableName}}`). A variable without a value stops the generator before anything is written. Option values must match their pattern and can never contain `..`.

### A rule in validation

```text evidence="verified"
$ pso validate
WARNING PSO_PLUGIN_RULE orchestrators/gateway/src/main.ts: audit/no-console-log: use the request logger, not console.log (line 15)
        hint: ctx.log.info(...) keeps the correlation id
gateway: 12 resource(s), digest e010c0bcf740
catalog: 12 resource(s), digest f4307ea2aac8
OK
```

A rule with `"severity": "error"` makes `pso validate` exit 1, so it works as a CI gate like the built-in checks. Rules are evaluated over each project's files (`node_modules`, `dist`, `target`, `build`, `.pso` and `.infra` excepted); the file is read as text and nothing is run.

### A command, and its interface

A plugin command runs only when you type it. PSO checks the arguments against the command's `usage` first, verifies the plugin's integrity, and then starts the entry file:

| Part | Value |
|---|---|
| program | the Node.js that runs PSO, with the entry file; no shell |
| arguments | the positional arguments, then the flags as given (`--format json`) |
| working directory | the directory you ran `pso` from |
| environment | only `PATH`, `PATHEXT`, `SystemRoot`, `SystemDrive`, `WINDIR`, `ComSpec`, `TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE`, `LANG`, `LC_ALL`, `TERM`, `NO_COLOR`, `FORCE_COLOR`, `CI`, the variables the manifest lists in `env`, and the `PSO_PLUGIN_*` set below. On Windows, Node.js adds the system variables a process needs (`HOMEDRIVE`, `USERNAME`, ...). Nothing else: a secret in your shell is not visible to the plugin unless its manifest names it |
| `PSO_PLUGIN_NAME`, `PSO_PLUGIN_VERSION`, `PSO_PLUGIN_ROOT` | the plugin, as registered, and its folder |
| `PSO_PLUGIN_COMMAND`, `PSO_PLUGIN_ARGS` | the command name, and `{"positionals":[...],"flags":{...}}` as PSO parsed them |
| `PSO_WORKSPACE_ROOT`, `PSO_CLI_VERSION` | the workspace and the version of PSO |
| input and output | the terminal's: the command can prompt and print |
| exit code | the command's, unchanged |

`env` cannot name `PSO_*` variables, `NODE_OPTIONS`, `NODE_PATH`, `LD_*` or `DYLD_*`. A command is code you chose to trust when you registered the plugin: review it like any dependency.

### When a plugin changes

```text evidence="verified"
$ pso validate
ERROR   PSO_PLUGIN_INTEGRITY pso.workspace.json: plugin "audit": the files changed since the plugin was registered (version 1.0.0 -> 1.0.0, integrity sha256-505140ef7d66... -> sha256-9479e85b4a74...); nothing it contributes is used
        hint: Review the change, then `pso plugin:update audit` to accept it
gateway: 12 resource(s), digest e010c0bcf740
catalog: 12 resource(s), digest f4307ea2aac8
FAILED
```

Until you run `pso plugin:update audit`, its generator, rules and command are refused, and `pso doctor` and `pso plugin:list` exit 1. `plugin:update` validates the plugin again and records the new version and integrity. `pso plugin:remove audit` unregisters it and leaves its files in place.

### Plugin diagnostics

| Code | Meaning |
|---|---|
| `PSO_PLUGIN_MANIFEST_MISSING`, `PSO_PLUGIN_MANIFEST_JSON` | no `pso-plugin.json`, or it (or `package.json`) is not valid JSON |
| `PSO_PLUGIN_MANIFEST_SCHEMA` | a `schemaVersion` this CLI does not read |
| `PSO_PLUGIN_MANIFEST_UNKNOWN_KEY`, `PSO_PLUGIN_MANIFEST_INVALID` | a key the schema does not have, or a value that breaks its rules |
| `PSO_PLUGIN_PATH` | a path leaves the plugin or the project, or names a file the plugin does not have |
| `PSO_PLUGIN_LINK`, `PSO_PLUGIN_TOO_LARGE` | a link inside the plugin; more than 2000 files or 20 MiB |
| `PSO_PLUGIN_COLLISION` | a built-in command or family, or a name another plugin already contributes |
| `PSO_PLUGIN_NAME_MISMATCH`, `PSO_PLUGIN_VERSION_MISMATCH` | the registered and the manifest names differ; `package.json` and the manifest disagree on the version |
| `PSO_PLUGIN_INTEGRITY` | the files or the version changed since registration |
| `PSO_PLUGIN_MISSING`, `PSO_PLUGIN_LOCK_SHAPE` | the registered folder is gone; a `plugins` entry is malformed or leaves the workspace |
| `PSO_PLUGIN_RULE` | a finding of a plugin rule (its severity is the rule's) |

## Incremental discovery

The static analysers (modules, routes and controllers of the orchestrator, the Spring application class, Dispatch handlers, the DTOs of the frontend contract) record what they extract from each file in `.infra/work/cache/discovery.json`, the workspace's local work state that is never committed. On the next run, a file whose size and modification time did not change is not read or parsed again; a file with a new modification time is hashed (SHA-256), and parsed only when its content changed. The directory walk still runs every time, so new, renamed and deleted files are always seen.

- The results are the same with and without the cache: the test suite compares `pso validate`, `routes:list`, `inspect`, `dispatch:inspect`, `frontend:validate` and `frontend:contracts --check` byte for byte, before and after edits, renames and deletions.
- The whole cache is discarded when PSO's version or `pso.workspace.json` changes (configuration, services, registered plugins). Plugin rules are not cached: they run on every validation.
- `pso validate --no-cache`, or `PSO_NO_CACHE=1` for every command, bypasses it: nothing is read from or written to the cache. Deleting the file is always safe.
- A cache that cannot be read is ignored, and one that cannot be written (a read-only checkout in CI) is not an error.

On a generated workspace with 80 orchestrator modules, 160 routes and five Spring services (about 320 source files), the analysis inside `pso validate` took a median of about 400 ms without the cache and about 260 ms with it, and `pso routes:list` about 140 ms and 50 ms. The command as a whole gains less (about 1.8 s to 1.3 s in the same runs), because starting Node.js and loading the CLI do not change. These figures come from one development machine under load and vary from run to run.

## Changing the framework itself

The rest of this page is for people changing PSO's own sources.

- **New resource kinds:** add a `KindSpec` to `packages/core/src/conventions.ts`; discovery, validation and manifests pick it up.
- **New commands:** add a module exporting `Record<string, Command>` and spread it into `packages/cli/src/registry.ts`. The CLI reference, AI contexts and search index include it automatically.
- **Guards:** `src/.app/guards/*.guard.ts` (global) or `src/modules/<module>/guards/*.guard.ts` (module-local) exporting `Guard`.
- **Documentation pages:** add a Markdown file with front matter under `packages/cli/docs/<section>/`.
- **A new static analyser:** read files through `memoFile(analyzer, file, compute)` from `@pso/core`, with a `compute` that depends only on the file's text and returns plain JSON data, and put a version in the analyser id (`"http.routes@1"`): change the id when the extraction changes, or old cache entries would be reused.

### Worked example: a new built-in command

A command is an object with a `usage`, a `summary` and a `run` function that returns an exit code:

```typescript title="packages/cli/src/commands-hello.ts"
import { emit, type Command } from "./commands.ts";

export const HELLO_COMMANDS: Record<string, Command> = {
  "hello:world": {
    usage: "pso hello:world [--shout] [--json]",
    summary: "Print a greeting (an example command)",
    run(ctx) {
      const text = ctx.flags["shout"] === true ? "HELLO" : "hello";
      emit(ctx, { greeting: text }, text);   // prints text, or the object with --json
      return 0;                              // the exit code
    },
  },
};
```

Register it:

```typescript title="packages/cli/src/registry.ts"
import { HELLO_COMMANDS } from "./commands-hello.ts";
export const ALL_COMMANDS = { /* ... */ ...HELLO_COMMANDS };
```

Then add the practical notes the reference page requires:

```typescript title="packages/cli/src/portal/cli-notes.ts"
"hello:world": { examples: ["pso hello:world", "pso hello:world --shout"], failures: ["Prints nothing else; there is nothing to fail."] },
```

### What will tell you what you forgot

The documentation tests are the checklist. For a new command they verify (all existing, targeted tests):

| Test | Fails when |
|---|---|
| every implemented command has its own reference page with usage | the command is not in the registry, or its `usage` is missing |
| every registered command has practical reference notes | `CLI_NOTES` has no examples or no failure guidance |
| documented commands exist, and every flag used with them is accepted | a documentation page uses a flag that is not in the command's `usage` |
| docs drift | a page mentions a command that does not exist |

Rules the real commands follow, and that you should too (plugin commands included):

- **Destructive operations** need an explicit confirmation flag (`--yes`) and a `--dry-run` where it makes sense.
- **Never overwrite** a user's file silently: report a conflict; `--force` is the explicit override.
- **Exit codes:** `0` success, `1` problems found or a refusal (for example `pso uninstall` without `--yes`), `2` not implemented or blocked by a missing toolchain (the installer without Inno Setup), `3` is used by `pso deploy` when `--yes` is missing.
- **Secrets** never appear in output.
- **Do not execute project code** from a command that discovers or validates.

### Adding a resource kind

A `KindSpec` says which suffix identifies a kind, which directory owns it and how it is named. After adding one, `pso validate`, `pso inspect` and the manifest recognise it, and a misplaced file of that kind becomes `PSO_MISPLACED_RESOURCE` (see [Convention over configuration](/concepts/convention-over-configuration)).

## Common mistakes

- Editing a registered plugin and expecting the change to apply: the integrity check refuses it until `pso plugin:update <name>`. This is deliberate; review the change first.
- Registering a plugin from outside the workspace, or one installed with `npm link` that points to a folder with links inside it: copy or install it into the workspace instead.
- Writing a rule with a pattern that matches too much (`.*`): every file of every project is reported. Test it on one project with `files` narrowed first.
- Template text that uses `{{x}}` for something other than a PSO variable (a Vue or Angular template): write `{{ x }}` with spaces, which PSO leaves alone.
- Adding a built-in command without `CLI_NOTES` (the tests fail by design), or documenting a flag that is not in `usage`.
- Making a command or an analyser that runs project code during validation.

## Next steps

- [Why discovery does not execute application code](/concepts/why/why-no-code-execution-in-discovery)
- [Structural discovery](/concepts/structural-discovery)
- [Guards](/orchestrator/requests/guards)
- [Architecture decisions](/concepts/why/why-cli-manages-infrastructure)
