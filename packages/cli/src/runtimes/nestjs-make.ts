import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { findWorkspaceRoot, loadWorkspace, NAME_PATTERNS } from "@pso/core";
import { str } from "../args.ts";
import { check as checkContract, contractHint, guard, pickContract, tsClientFiles } from "../client-gen.ts";
import { emit, resolveProject, type Command, type Ctx } from "../commands.ts";
import { CliError } from "../fsx.ts";
import { applyPlan, classify, dtoSource, emptyPlan, MODULAR_PATHS, reader, type Plan } from "../http-gen.ts";
import { camel, pascal } from "../templates.ts";
import { addNamedImport, addToArrayProperty } from "../ts-edit.ts";
import { NESTJS_MAKE } from "./nestjs-kinds.ts";
import { modulesList } from "./nestjs-modules.ts";

/**
 * The `pso make:*` commands in a NestJS service. A module has the folders of an orchestrator module (the same paths, from MODULAR_PATHS)
 * plus repositories/ and entities/; its MODULE.pso.ts holds the NestJS module class, and src/modules/index.ts lists the modules. Each
 * command writes one file in the folder of its layer and registers it there. Existing code is never overwritten.
 */
const P = MODULAR_PATHS;
export const MODULES_INDEX = "src/modules/index.ts";
const repositoryPath = (mod: string, name: string): string => `${P.dir(mod)}/repositories/${name}.repository.ts`;
const entityPath = (mod: string, name: string): string => `${P.dir(mod)}/entities/${name}.entity.ts`;

const need = (ctx: Ctx, i: number, what: string): string => {
  const v = ctx.positionals[i];
  if (!v) throw new CliError(`Missing ${what}`);
  if (!NAME_PATTERNS.kebab.test(v)) throw new CliError(`Invalid ${what} "${v}"`, "Use kebab-case, e.g. customer-orders");
  return v;
};

interface Work { ctx: Ctx; root: string; service: string; plan: Plan; notes: string[] }
const read = (w: Work, rel: string): string | undefined => reader(w.root, w.plan)(rel);
const update = (w: Work, rel: string, text: string): void => { w.plan[rel in w.plan.create ? "create" : "update"][rel] = text; };
const eol = (text: string, like: string): string => (like.includes("\r\n") ? text.replace(/\r?\n/g, "\r\n") : text);

function create(w: Work, rel: string, text: string): void {
  if (read(w, rel) !== undefined) throw new CliError(`${rel} already exists`, "Existing code is never overwritten");
  w.plan.create[rel] = text;
}

const moduleText = (w: Work, mod: string): string => {
  if (!NAME_PATTERNS.kebab.test(mod)) throw new CliError(`Invalid module name "${mod}"`, "Use kebab-case, e.g. customer-orders");
  const text = read(w, P.module(mod));
  if (text === undefined) throw new CliError(`Module "${mod}" does not exist`, `Run \`pso make:module ${mod} --service ${w.service}\` first`);
  return text;
};

/** Lists `cls` (from `rel`) in a property of the module's @Module({ ... }). */
function register(w: Work, mod: string, property: "controllers" | "providers" | "exports", cls: string, rel: string): void {
  const file = P.module(mod), before = moduleText(w, mod);
  try {
    const text = addToArrayProperty(addNamedImport(before, P.importOf(file, rel), [cls]), property, cls, { alreadyHas: (e) => e.getText() === cls, inline: true });
    update(w, file, eol(text, before));
  } catch { throw new CliError(`${file} has no \`${property}: [ ... ]\` list in @Module({ ... })`, `Add \`${property}: []\` to it`); }
}

/** An entity belongs to the module through TypeOrmModule.forFeature([...]) in its imports. */
function registerEntity(w: Work, mod: string, cls: string, rel: string): void {
  const file = P.module(mod), before = moduleText(w, mod);
  let text = addNamedImport(before, P.importOf(file, rel), [cls]);
  const feature = /TypeOrmModule\.forFeature\(\[([^\]]*)\]\)/.exec(text);
  if (feature) {
    const names = feature[1]!.split(",").map((x) => x.trim()).filter(Boolean);
    if (!names.includes(cls)) text = text.replace(feature[0], `TypeOrmModule.forFeature([${[...names, cls].join(", ")}])`);
  } else {
    try { text = addToArrayProperty(addNamedImport(text, "@nestjs/typeorm", ["TypeOrmModule"]), "imports", `TypeOrmModule.forFeature([${cls}])`, { inline: true }); }
    catch { throw new CliError(`${file} has no \`imports: [ ... ]\` list in @Module({ ... })`, "Add `imports: []` to it"); }
  }
  update(w, file, eol(text, before));
}

function registerModule(w: Work, cls: string, rel: string): void {
  const before = read(w, MODULES_INDEX);
  let text = before === undefined ? undefined : addNamedImport(before, P.importOf(MODULES_INDEX, rel), [cls]);
  const at = text === undefined ? undefined : modulesList(text);
  if (before === undefined || text === undefined || !at) throw new CliError(`${MODULES_INDEX} has no \`export const modules = [ ... ]\``, "It lists the modules of the service: pso create service writes it");
  if (!at.names.includes(cls)) {
    const lines = text.slice(at.start, at.end).includes("\n"); // one module per line, as the template writes it, or all in one
    if (at.last === undefined) text = `${text.slice(0, at.start)}${lines ? `\n  ${cls},\n` : cls}${text.slice(at.end)}`;
    else text = `${text.slice(0, at.last)},${lines ? "\n  " : " "}${cls}${text.slice(at.last)}`;
  }
  update(w, MODULES_INDEX, eol(text, before));
}

/** Refuses what needs a database in a service that was created without one (pso make:migration says the same). */
function withDatabase(w: Work): void {
  const root = findWorkspaceRoot(w.ctx.cwd);
  const svc = root ? loadWorkspace(root).config?.services.find((s) => s.name === w.service) : undefined;
  if (svc && svc.db !== "postgres") throw new CliError(`Service "${svc.name}" has no database`, "Create it with `pso create service <name> --runtime nestjs --experimental --db postgres`");
}

const injectable = (cls: string, says: string): string => `import { Injectable } from "@nestjs/common";\n\n/** ${says} */\n@Injectable()\nexport class ${cls} {\n}\n`;

const controllerSource = (cls: string, path: string, scope: string): string => `import { Controller } from "@nestjs/common";

/**
 * Receives and delivers; the rules are in the services. Every route says who may call it, or the service does not start:
 *
 *   @Get(":id")
 *   @RequireScopes("${scope}:read")            // from @pso/security; or @Public() / @Authenticated() from @pso/nestjs
 *   find(@Param("id", uuid()) id: string) {}   // uuid() and check({ ... }) from @pso/nestjs refuse a bad value with a 400
 */
@Controller("${path}")
export class ${cls} {
}
`;

const entitySource = (cls: string, table: string, name: string, service: string): string => `import { Column, Entity, PrimaryColumn } from "typeorm";

/** A row of \`${table}\`. Its table comes from a migration (pso make:migration create-${name} --service ${service}): TypeORM never changes the schema. */
@Entity({ name: "${table}" })
export class ${cls} {
  @PrimaryColumn({ type: "uuid" })
  id!: string;

  @Column({ type: "timestamptz", name: "created_at" })
  createdAt!: Date;
}
`;

const repositorySource = (cls: string, entity: string, from: string): string => `import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { ${entity} } from "${from}";

/** The queries on ${entity}. Controllers and services never query the database themselves (pso validate checks it). */
@Injectable()
export class ${cls} {
  constructor(@InjectRepository(${entity}) private readonly table: Repository<${entity}>) {}

  find(id: string): Promise<${entity} | null> {
    return this.table.findOneBy({ id });
  }
}
`;

const mapperSource = (name: string): string => `/**\n * Mapper "${name}": converts a row or a remote answer into what this API publishes. Copy only the fields of the response,\n * so nothing internal leaves by accident.\n */\nexport function to${pascal(name)}(record: { id: string }): { id: string } {\n  return { id: record.id };\n}\n`;
const contractSource = (name: string): string => `/** Shapes the layers of this module share for "${name}" (types only, no behaviour). */\nexport interface ${pascal(name)} {\n  id: string;\n}\n`;
const plural = (s: string): string => (s.endsWith("s") ? s : s.endsWith("y") ? `${s.slice(0, -1)}ies` : `${s}s`);

/** The entity a repository is for: the one with its name, or the only one of the module. */
function entityOf(w: Work, mod: string, name: string): { cls: string; rel: string } {
  const dir = join(w.root, ...P.dir(mod).split("/"), "entities");
  const all = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".entity.ts")).map((f) => f.slice(0, -".entity.ts".length)) : [];
  const found = [name, name.replace(/ies$/, "y"), name.replace(/s$/, "")].find((n) => all.includes(n)) ?? (all.length === 1 ? all[0] : undefined);
  if (!found) throw new CliError(all.length ? `Module "${mod}" has several entities and none is named "${name}"` : `Module "${mod}" has no entity`, all.length ? `Name one: pso make:repository ${mod} <${all.join("|")}>` : `A repository queries one: pso make:entity ${mod} <name> --service ${w.service}`);
  return { cls: `${pascal(found)}Entity`, rel: entityPath(mod, found) };
}

const MAKERS: Readonly<Record<keyof typeof NESTJS_MAKE, (w: Work) => void>> = {
  module(w) {
    const mod = need(w.ctx, 0, "module name"), rel = P.module(mod), cls = `${pascal(mod)}Module`;
    if (mod === "health") throw new CliError('"health" is reserved by the framework');
    create(w, rel, `import { Module } from "@nestjs/common";\n\n/** Everything of ${mod}: what is not listed here does not exist for NestJS. */\n@Module({\n  imports: [],\n  controllers: [],\n  providers: [],\n  exports: [],\n})\nexport class ${cls} {}\n`);
    registerModule(w, cls, rel);
  },
  controller(w) {
    const mod = need(w.ctx, 0, "module name"), name = w.ctx.positionals[1] ? need(w.ctx, 1, "controller name") : mod;
    const prefix = str(w.ctx.flags["prefix"]) ?? `/${name}`, cls = `${pascal(name)}Controller`, rel = P.controller(mod, name);
    if (!/^\/[a-z0-9/_-]*$/.test(prefix)) throw new CliError(`Invalid --prefix "${prefix}"`, "Example: --prefix /orders (the service prefix comes before it)");
    register(w, mod, "controllers", cls, rel);
    create(w, rel, controllerSource(cls, prefix.slice(1), mod));
  },
  service(w) {
    const mod = need(w.ctx, 0, "module name"), name = w.ctx.positionals[1] ? need(w.ctx, 1, "service name") : mod;
    const cls = `${pascal(name)}Service`, rel = P.service(mod, name);
    register(w, mod, "providers", cls, rel);
    if (w.ctx.flags["export"] === true) register(w, mod, "exports", cls, rel);
    create(w, rel, injectable(cls, `The rules of ${name}. Data comes from the repositories and other services from the providers of this module.`));
  },
  provider(w) {
    const name = need(w.ctx, 0, "provider name"), mod = str(w.ctx.flags["module"]);
    if (!mod) throw new CliError("A provider belongs to a module", `pso make:provider ${name} --module <module>`);
    const cls = `${pascal(name)}Provider`, rel = P.provider(mod, name);
    register(w, mod, "providers", cls, rel);
    create(w, rel, `import { Injectable } from "@nestjs/common";
import { UpstreamClient } from "@pso/http";

/**
 * Calls another service. \`this.client.get("<service>", "/path")\` finds it by name (PSO_UPSTREAM_<SERVICE>), with its TLS, retries and
 * circuit breaker, and carries the correlation id. With a contract of that service, pso make:client writes the typed client for you.
 */
@Injectable()
export class ${cls} {
  constructor(private readonly client: UpstreamClient) {}
}
`);
  },
  dto(w) {
    const mod = need(w.ctx, 0, "module name"), name = need(w.ctx, 1, "dto name");
    moduleText(w, mod);
    create(w, P.dto(mod, name, w.ctx.flags["response"] === true ? "response" : "request"), dtoSource(`${pascal(name)}Dto`, str(w.ctx.flags["fields"])));
  },
  mapper(w) { const mod = need(w.ctx, 0, "module name"), name = need(w.ctx, 1, "mapper name"); moduleText(w, mod); create(w, P.mapper(mod, name), mapperSource(name)); },
  contract(w) { const mod = need(w.ctx, 0, "module name"), name = need(w.ctx, 1, "contract name"); moduleText(w, mod); create(w, P.contract(mod, name), contractSource(name)); },
  entity(w) {
    const mod = need(w.ctx, 0, "module name"), name = need(w.ctx, 1, "entity name");
    withDatabase(w);
    const cls = `${pascal(name)}Entity`, rel = entityPath(mod, name), table = plural(name).replace(/-/g, "_");
    registerEntity(w, mod, cls, rel);
    create(w, rel, entitySource(cls, table, name, w.service));
    w.notes.push(`next: pso make:migration create-${plural(name)} --service ${w.service}, with the table ${table}`);
  },
  repository(w) {
    const mod = need(w.ctx, 0, "module name"), name = w.ctx.positionals[1] ? need(w.ctx, 1, "repository name") : mod;
    const cls = `${pascal(name)}Repository`, rel = repositoryPath(mod, name);
    withDatabase(w);
    moduleText(w, mod);
    const entity = entityOf(w, mod, name);
    register(w, mod, "providers", cls, rel);
    create(w, rel, repositorySource(cls, entity.cls, P.importOf(rel, entity.rel)));
  },
  client(w) {
    const target = need(w.ctx, 0, "name of the service to call"), mod = str(w.ctx.flags["module"]);
    if (!mod) throw new CliError("A client belongs to a module", `pso make:client ${target} --module <module>`);
    const found = pickContract(w.ctx, target);
    if (!found) throw new CliError(`No contract describes service "${target}"`, contractHint(w.ctx, target));
    const contract = checkContract(found, "node");
    const g = tsClientFiles(contract, P, mod, { nestjs: true });
    register(w, mod, "providers", g.client.cls, g.client.rel);
    guard(w.root, { [g.types.rel]: g.types.text, [g.client.rel]: g.client.text }, w.ctx.flags["force"] === true);
    for (const [rel, text] of [[g.types.rel, g.types.text], [g.client.rel, g.client.text]] as const) w.plan[read(w, rel) === undefined ? "create" : "update"][rel] = text;
    w.notes.push(`from ${found.file} (${contract.name} ${contract.version}). Declare it: PSO_UPSTREAM_${target.toUpperCase().replace(/[^A-Z0-9]/g, "_")}=<host>:<port> (and its TLS settings)`);
  },
};

function runNest(ctx: Ctx, kind: string, project: { root: string; name: string }): number {
  const maker = MAKERS[kind as keyof typeof MAKERS] as ((w: Work) => void) | undefined;
  if (!maker) throw new CliError(`make:${kind} is not available for a NestJS service${NOT_IN_NESTJS[kind] ? `: ${NOT_IN_NESTJS[kind]}` : ""}`, `Available: ${[...Object.keys(NESTJS_MAKE), "migration", "test"].map((k) => `make:${k}`).join(", ")}`);
  if (!existsSync(join(project.root, ...MODULES_INDEX.split("/")))) throw new CliError(`${basename(project.root)} does not have ${MODULES_INDEX}`, "The generators write into the structure of `pso create service <name> --runtime nestjs --experimental`");
  const w: Work = { ctx, root: project.root, service: basename(project.name), plan: emptyPlan(), notes: [] };
  maker(w);
  const { rows, plan } = classify(w.root, w.plan);
  const dry = ctx.flags["dry-run"] === true;
  if (!dry) applyPlan(w.root, plan);
  emit(ctx, { dryRun: dry, files: rows }, rows.map((r) => `${dry ? "[dry-run] " : ""}${r.action.padEnd(9)} ${r.path}`).join("\n") || "(nothing to do)");
  if (!dry && ctx.flags["json"] !== true) for (const n of w.notes) ctx.print(`\n${n}`);
  return 0;
}

const NO_DISPATCH = "PSO Dispatch is not available in the experimental NestJS runtime";
const NOT_IN_NESTJS: Readonly<Record<string, string>> = {
  "dispatch-event": NO_DISPATCH, "dispatch-handler": NO_DISPATCH, notifier: "PSO Channels is not available in the experimental NestJS runtime",
  guard: "access is declared on each route (@RequireScopes, @RequireRoles, @Authenticated, @Public)", route: "write the method in the controller, with NestJS's @Get / @Post and its access rule",
  crud: "it generates Spring Boot services; the product CRUD of `pso create service` is the example to follow", resource: "it generates Spring Boot services; the product CRUD of `pso create service` is the example to follow",
  request: "use make:dto <module> <name>", response: "use make:dto <module> <name> --response", exception: "throw HttpError from @pso/http",
};

/** The project a command is for, when it is a NestJS service. Any other case is the command's own business, its errors included. */
function nestProject(ctx: Ctx): { root: string; name: string } | undefined {
  try { const p = resolveProject(ctx); return p.runtime === "nestjs" ? { root: p.root, name: p.name } : undefined; } catch { return undefined; }
}

/** Commands of make:* that already know every runtime of the catalog. */
const COMMON = new Set(["make:migration", "make:test"]);
const DISPATCH = /^dispatch:(install|remove|outbox)$|^channels:enable$/;

/** Kinds that take a module and a name here, and one name everywhere else (their limit in registry.ts is 2). */
const TWO_NAMES = new Set(["make:entity", "make:repository"]);

/** Gives every `make:*` command its NestJS form, and makes the Dispatch and Channels commands say what this runtime does not have. */
export function withNestjs(commands: Record<string, Command>): void {
  for (const [name, command] of Object.entries(commands)) {
    const make = name.startsWith("make:") && !COMMON.has(name);
    if (!make && !DISPATCH.test(name)) continue;
    const run = command.run.bind(command);
    command.run = (ctx) => {
      const project = nestProject(ctx);
      if (!project) {
        if (TWO_NAMES.has(name) && ctx.positionals.length > 1) throw new CliError(`Unexpected argument "${ctx.positionals[1]}" for \`pso ${name}\`: only a NestJS service takes <module> <name>`, `Usage: ${command.usage}`, 2);
        return run(ctx);
      }
      if (make) return runNest(ctx, name.slice("make:".length), project);
      throw new CliError(`${name.startsWith("channels") ? "PSO Channels is not available in the experimental NestJS runtime" : NO_DISPATCH}. Nothing was changed`, "Publish and consume events in a service of another runtime, or call the service over HTTP (pso make:client)");
    };
  }
}
