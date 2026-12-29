import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { NAME_PATTERNS, contractSchemaProblems, findWorkspaceRoot, loadWorkspace, orchestratorsOf } from "@pso/core";
import { CliError, writeFiles } from "./fsx.ts";
import { str } from "./args.ts";
import { camel, pascal } from "./templates.ts";
import { emit, resolveProject, type Command, type Ctx } from "./commands.ts";
import { makeFiles } from "./generators.ts";
import { emptyPlan, modulePaths, reader, type Plan } from "./http-gen.ts";
import { addNamedImport, addToArrayProperty } from "./ts-edit.ts";
import { runPlan } from "./commands-http.ts";
import { orchestratorComponentDir, requireConsistent, springStructure } from "./project-structure.ts";
import { isNativeClientRuntime, nativeClientPlan } from "./client-gen-native.ts";

/**
 * `pso make:client <service>`: a typed client of another service, generated from that service's contract (`*.contract.json`, the file
 * `pso make:resource` / `pso make:contract` write and `pso validate` keeps identical in the orchestrator and in the service).
 *
 *   orchestrator (modular)   modules/<module>/contracts/<service>-client.contract.ts   the request/response types of the contract
 *                            modules/<module>/providers/<service>-client.provider.ts   an injectable client on UpstreamClient,
 *                                                                                     registered in the module's providers
 *   Spring (layered)         infrastructure/client/<Service>Client.java                a @Component on PsoHttpClient
 *                            infrastructure/client/<service>/<Type>.java               one record per schema of the contract
 *   ASP.NET Core, Laravel, FastAPI, Django: see client-gen-native.ts (on each SDK's service client)
 *
 * Generated files start with a `@pso-generated` line that carries a digest of the rest of the file. Regenerating (after the contract
 * changed) replaces a file whose digest still matches, i.e. one nobody edited; a file that was edited is a conflict and nothing at all is
 * written unless --force is given. The output depends only on the contract, so regenerating an unchanged contract changes nothing.
 * A contract without payload types gives methods typed `unknown` (TypeScript) / `JsonNode` (Java); a service with no contract keeps the
 * plain Spring skeleton of earlier versions.
 */

// ---------------------------------------------------------------------------------------------------------------- contract model

export interface TypeRef { type?: string; format?: string; items?: TypeRef; $ref?: string; nullable?: boolean; description?: string }
export interface SchemaDef { type: string; properties?: Record<string, TypeRef>; required?: string[]; enum?: string[]; description?: string }
export interface Operation { id: string; method: string; path: string; query?: Record<string, TypeRef>; request?: TypeRef; response?: TypeRef; description?: string }
export interface ServiceContract { name: string; version: string; service: string; operations: Operation[]; schemas?: Record<string, SchemaDef> }
export interface FoundContract { contract: ServiceContract; file: string }

/** Every contract in the workspace whose `service` is `target` (the copy inside the target service first, then the orchestrators'). */
export function findContracts(root: string, target: string): FoundContract[] {
  const { config } = loadWorkspace(root);
  if (!config) return [];
  const ordered = [...config.services].sort((a, b) => (a.name === target ? -1 : b.name === target ? 1 : 0));
  const out = new Map<string, FoundContract>();
  for (const s of ordered) {
    const dirs = s.runtime === "node" ? ["src/.app/contracts", "src/contracts"] : s.runtime === "spring-boot" ? ["src/main/resources/contracts"] : [];
    for (const d of dirs) {
      const abs = join(root, ...s.path.split("/"), ...d.split("/"));
      if (!existsSync(abs)) continue;
      for (const f of readdirSync(abs).filter((x) => x.endsWith(".contract.json")).sort()) {
        let c: ServiceContract;
        try { c = JSON.parse(readFileSync(join(abs, f), "utf8").replace(/^\uFEFF/, "")) as ServiceContract; } catch { continue; }
        if (c && c.service === target && typeof c.name === "string" && !out.has(c.name)) out.set(c.name, { contract: c, file: `${s.path}/${d}/${f}` });
      }
    }
  }
  return [...out.values()];
}

export const refName = (r: string): string => r.replace(/^#\/schemas\//, "");
export const pathParams = (path: string): string[] => [...path.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}|:([A-Za-z][A-Za-z0-9]*)/g)].map((m) => (m[1] ?? m[2])!);
export const methodName = (id: string): string => (/^[a-z][A-Za-z0-9]*$/.test(id) ? id : camel(id.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase()));

export function check(found: FoundContract, runtime: string): ServiceContract {
  const c = found.contract;
  const problems = contractSchemaProblems(c as unknown as Record<string, unknown>);
  const ids = new Set<string>();
  for (const op of c.operations ?? []) {
    if (typeof op.id !== "string" || typeof op.method !== "string" || typeof op.path !== "string" || !op.path.startsWith("/")) { problems.push("each operation needs an id, a method and a path starting with /"); continue; }
    const m = methodName(op.id);
    if (!m || ids.has(m)) problems.push(`operation "${op.id}" does not give a unique method name`);
    ids.add(m);
    const verbs = runtime === "node" ? ["GET", "POST", "PUT", "PATCH", "DELETE"] : ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
    if (!verbs.includes(op.method.toUpperCase())) problems.push(`operation "${op.id}": method ${op.method} is not supported by the ${runtime === "node" ? "orchestrator's UpstreamClient" : runtime === "spring-boot" ? "PsoHttpClient" : "service client"}`);
    if (op.request !== undefined && ["GET", "DELETE", "HEAD", "OPTIONS"].includes(op.method.toUpperCase())) problems.push(`operation "${op.id}": ${op.method} takes no request body`);
  }
  if (problems.length) throw new CliError(`The contract ${found.file} cannot generate a client:\n - ${problems.join("\n - ")}`, "Fix the contract (both copies), then `pso validate`");
  return c;
}

// ---------------------------------------------------------------------------------------------------------------- generated-file guard

const MARK = "@pso-generated";
const digest = (body: string): string => createHash("sha256").update(body.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);
/** `prefix` precedes the comment on the first line where the language needs it (PHP: `<?php // @pso-generated ...`). */
export function stamp(text: string, c: ServiceContract, comment: string, prefix = ""): string {
  return `${prefix}${comment} ${MARK} make:client contract=${c.name}@${c.version} digest=${digest(text)} (regenerate with pso make:client; edit a copy, not this file)\n${text}`;
}
/** True when `existing` is a generated file nobody edited since (its digest still matches its content). */
function untouched(existing: string): boolean {
  const nl = existing.indexOf("\n");
  const first = nl < 0 ? existing : existing.slice(0, nl);
  const m = new RegExp(`${MARK} make:client contract=\\S+ digest=([0-9a-f]{16})`).exec(first);
  return !!m && digest(existing.slice(nl + 1)) === m[1];
}

// ---------------------------------------------------------------------------------------------------------------- TypeScript

function tsType(t: TypeRef | undefined): string {
  if (!t) return "unknown";
  let s: string;
  if (t.$ref) s = refName(t.$ref);
  else if (t.type === "array") s = `Array<${tsType(t.items)}>`;
  else if (t.type === "integer" || t.type === "number") s = "number";
  else if (t.type === "boolean") s = "boolean";
  else if (t.type === "string") s = "string";
  else s = "unknown";
  return t.nullable ? `${s} | null` : s;
}
const doc = (text: string | undefined, indent: string): string => (text ? `${indent}/** ${text.replace(/\*\//g, "* /").replace(/\s+/g, " ").trim()} */\n` : "");

export function tsClientFiles(c: ServiceContract, P: ReturnType<typeof modulePaths>, mod: string, o: { nestjs?: boolean } = {}): { types: { rel: string; text: string }; client: { rel: string; text: string; cls: string } } {
  const base = `${c.service}-client`;
  const typesRel = P.contract(mod, base), clientRel = P.provider(mod, base);
  const cls = `${pascal(c.service)}Client`;
  const SERVICE = `${c.service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_SERVICE`;
  const schemaNames = Object.keys(c.schemas ?? {}).sort();
  const types: string[] = [
    `/**`,
    ` * Types of the "${c.service}" API from the contract "${c.name}" ${c.version} (generated by pso make:client). They describe what the`,
    ` * service accepts and answers; they are checked by the compiler only: the service's answer is not validated at run time.`,
    ` */`,
    `export const ${SERVICE} = "${c.service}" as const;`,
    ``,
  ];
  for (const n of schemaNames) {
    const s = c.schemas![n]!;
    types.push(doc(s.description, "").trimEnd());
    if (s.enum) { types.push(`export type ${n} = ${s.enum.map((v) => JSON.stringify(v)).join(" | ")};`, ``); continue; }
    types.push(`export interface ${n} {`);
    const req = new Set(s.required ?? []);
    for (const [p, t] of Object.entries(s.properties ?? {})) types.push(`${doc(t.description, "  ")}  ${p}${req.has(p) ? "" : "?"}: ${tsType(t)};`);
    types.push(`}`, ``);
  }
  const used = new Set<string>();
  const collect = (t: TypeRef | undefined): void => { if (!t) return; if (t.$ref) used.add(refName(t.$ref)); if (t.items) collect(t.items); };
  const methods: string[] = [];
  for (const op of c.operations) {
    collect(op.request); collect(op.response);
    const params = pathParams(op.path);
    const args: string[] = [];
    if (params.length) args.push(`params: { ${params.map((p) => `${p}: string | number`).join("; ")} }`);
    const q = Object.entries(op.query ?? {});
    const hasBody = op.request !== undefined || ["POST", "PUT", "PATCH"].includes(op.method.toUpperCase());
    if (hasBody) args.push(`body: ${tsType(op.request)}`);
    if (q.length) args.push(`query: { ${q.map(([k, t]) => `${k}?: ${tsType(t)}`).join("; ")} } = {}`);
    args.push(`opts: CallOptions = {}`);
    const ret = tsType(op.response);
    const path = op.path.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, ":$1");
    methods.push(
      `${doc(op.description ?? `${op.method.toUpperCase()} ${op.path} (operation "${op.id}")`, "  ")}  async ${methodName(op.id)}(${args.join(", ")}): Promise<${ret}> {`,
      `    const r = await this.client.call<${ret}>(${SERVICE}, ${JSON.stringify(path)}, { ...opts, method: "${op.method.toUpperCase()}"${params.length ? ", params" : ""}${q.length ? ", query" : ""}${hasBody ? ", body" : ""} });`,
      `    return r.data;`,
      `  }`,
      ``,
    );
  }
  if (methods.length) methods.pop();
  const typeImports = [SERVICE, ...[...used].sort().map((n) => `type ${n}`)];
  const client = [
    ...(o.nestjs ? [`import { Injectable } from "@nestjs/common";`, `import { UpstreamClient, type UpstreamCallOptions } from "@pso/http";`] : [`import { Injectable, UpstreamClient, type UpstreamCallOptions } from "@pso/http";`]),
    `import { ${typeImports.join(", ")} } from "${P.importOf(clientRel, typesRel)}";`,
    ``,
    `/** Per-call options: extra headers (an Idempotency-Key, for example), a shorter deadline, cancellation, the caller's credentials. */`,
    `export type CallOptions = Pick<UpstreamCallOptions, "headers" | "timeoutMs" | "signal" | "credentials">;`,
    ``,
    `/**`,
    ` * Typed client of the "${c.service}" service, generated by pso make:client from the contract "${c.name}" ${c.version}.`,
    ` * Every call goes through UpstreamClient: the service is resolved by name (no URL here), its endpoint prefix, TLS / mutual TLS,`,
    ` * retries and circuit breaker apply, correlation and trace travel with the call. ${o.nestjs ? "The service is declared in the environment" : "Inside a request, the route must declare the service"}`,
    ` * (${o.nestjs ? `PSO_UPSTREAM_${c.service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}` : `\`metadata: { services: ["${c.service}"] }\` in ROUTES.pso.ts`}). A non-2xx answer is an UpstreamCallError (\`e.is(404)\`, \`e.problem\`).`,
    ` */`,
    `@Injectable()`,
    `export class ${cls} {`,
    `  constructor(private readonly client: UpstreamClient) {}`,
    ``,
    ...methods,
    `}`,
    ``,
  ];
  return {
    types: { rel: typesRel, text: stamp(types.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").replace(/\n*$/, "\n"), c, "//") },
    client: { rel: clientRel, text: stamp(client.join("\n"), c, "//"), cls },
  };
}

// ---------------------------------------------------------------------------------------------------------------- Java

const JAVA_RESERVED = new Set("abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while record var yield".split(" "));
const javaName = (n: string): string => (JAVA_RESERVED.has(n) ? `${n}_` : n);
function javaType(t: TypeRef | undefined, imports: Set<string>): string {
  if (!t) { imports.add("com.fasterxml.jackson.databind.JsonNode"); return "JsonNode"; }
  if (t.$ref) return refName(t.$ref);
  if (t.type === "array") { imports.add("java.util.List"); return `List<${javaType(t.items, imports)}>`; }
  if (t.type === "boolean") return "Boolean";
  if (t.type === "integer") return t.format === "int64" ? "Long" : "Integer";
  if (t.type === "number") { if (t.format === "decimal") { imports.add("java.math.BigDecimal"); return "BigDecimal"; } return "Double"; }
  if (t.type === "string") {
    if (t.format === "uuid") { imports.add("java.util.UUID"); return "UUID"; }
    if (t.format === "date") { imports.add("java.time.LocalDate"); return "LocalDate"; }
    if (t.format === "date-time") { imports.add("java.time.OffsetDateTime"); return "OffsetDateTime"; }
    if (t.format === "decimal") { imports.add("java.math.BigDecimal"); return "BigDecimal"; }
    return "String";
  }
  imports.add("com.fasterxml.jackson.databind.JsonNode"); return "JsonNode";
}
const javadoc = (text: string | undefined, indent: string): string[] => (text ? [`${indent}/** ${text.replace(/\*\//g, "* /").replace(/\s+/g, " ").trim()} */`] : []);

export function springClientFiles(c: ServiceContract, basePkg: string): Record<string, string> {
  const files: Record<string, string> = {};
  const clientPkg = `${basePkg}.infrastructure.client`;
  const sub = c.service.toLowerCase().replace(/[^a-z0-9]/g, "");
  const typesPkg = `${clientPkg}.${/^[a-z]/.test(sub) ? sub : `s${sub}`}`;
  const dir = (pkg: string) => `src/main/java/${pkg.split(".").join("/")}`;
  const cls = `${pascal(c.service)}Client`;
  for (const n of Object.keys(c.schemas ?? {}).sort()) {
    const s = c.schemas![n]!;
    const imports = new Set<string>();
    let body: string[];
    if (s.enum) body = [...javadoc(s.description, ""), `public enum ${n} {`, `    ${s.enum.join(", ")}`, `}`];
    else {
      const comps = Object.entries(s.properties ?? {}).map(([p, t]) => `${javaType(t, imports)} ${javaName(p)}`);
      const renamed = Object.keys(s.properties ?? {}).filter((p) => JAVA_RESERVED.has(p));
      if (renamed.length) imports.add("com.fasterxml.jackson.annotation.JsonProperty");
      const withJson = Object.keys(s.properties ?? {}).map((p, i) => (JAVA_RESERVED.has(p) ? `@JsonProperty("${p}") ` : "") + comps[i]);
      body = [...javadoc(s.description ?? `"${n}" of the ${c.service} API (contract ${c.name} ${c.version}).`, ""), `public record ${n}(${withJson.length ? `\n        ${withJson.join(",\n        ")}` : ""}) {`, `}`];
    }
    const imp = [...imports].sort().map((i) => `import ${i};`);
    files[`${dir(typesPkg)}/${n}.java`] = stamp([`package ${typesPkg};`, ``, ...(imp.length ? [...imp, ``] : []), ...body, ``].join("\n"), c, "//");
  }
  const imports = new Set<string>(["com.pso.spring.http.PsoHttpClient", "com.pso.spring.http.PsoRequest", "org.springframework.http.HttpMethod", "org.springframework.stereotype.Component"]);
  const methods: string[] = [];
  let needsQuery = false;
  for (const op of c.operations) {
    const params = pathParams(op.path);
    const q = Object.entries(op.query ?? {});
    const args: string[] = [...params.map((p) => `Object ${javaName(p)}`)];
    const hasBody = op.request !== undefined || ["POST", "PUT", "PATCH"].includes(op.method.toUpperCase());
    if (hasBody) args.push(`${op.request !== undefined ? javaType(op.request, imports) : "Object"} body`);
    for (const [k, t] of q) args.push(`${javaType(t, imports)} ${javaName(k)}`);
    const path = op.path.replace(/:([A-Za-z][A-Za-z0-9]*)/g, "{$1}");
    const isList = op.response?.type === "array";
    const ret = javaType(op.response, imports);
    const elem = isList ? javaType(op.response!.items, imports) : ret;
    const raw = (t: string) => t.replace(/<.*$/, "");
    const lines: string[] = [];
    lines.push(...javadoc(op.description ?? `${op.method.toUpperCase()} ${op.path} (operation "${op.id}").`, "    "));
    lines.push(`    public ${ret} ${methodName(op.id)}(${args.join(", ")}) {`);
    let pathExpr = JSON.stringify(path), varsExpr = params.map((p) => javaName(p)).join(", ");
    if (q.length) {
      needsQuery = true; imports.add("java.util.ArrayList"); imports.add("java.util.List");
      lines.push(`        List<Object> vars = new ArrayList<>(${params.length ? `List.of(${varsExpr})` : ""});`);
      lines.push(`        String path = query(${JSON.stringify(path)}, vars${q.map(([k]) => `, "${k}", ${javaName(k)}`).join("")});`);
      pathExpr = "path"; varsExpr = "vars.toArray()";
    }
    const req = `PsoRequest.of(HttpMethod.${op.method.toUpperCase()}, SERVICE, ${pathExpr}${varsExpr ? `, ${varsExpr}` : ""})${hasBody ? ".body(body)" : ""}`;
    if (isList) { imports.add("java.util.List"); lines.push(`        ${raw(elem)}[] items = http.exchange(${req}, ${raw(elem)}[].class);`, `        return items == null ? List.of() : List.of(items);`); }
    else lines.push(`        return http.exchange(${req}, ${raw(ret)}.class);`);
    lines.push(`    }`, ``);
    methods.push(...lines);
  }
  if (Object.keys(c.schemas ?? {}).length) imports.add(`${typesPkg}.*`);
  const helper = needsQuery ? [
    `    /** Appends the query parameters that have a value as URI template variables (encoded by PsoHttpClient). */`,
    `    private static String query(String path, List<Object> vars, Object... pairs) {`,
    `        StringBuilder p = new StringBuilder(path);`,
    `        for (int i = 0; i < pairs.length; i += 2) {`,
    `            if (pairs[i + 1] != null) {`,
    `                p.append(p.indexOf("?") < 0 ? '?' : '&').append(pairs[i]).append("={q").append(vars.size()).append('}');`,
    `                vars.add(pairs[i + 1]);`,
    `            }`,
    `        }`,
    `        return p.toString();`,
    `    }`,
    ``,
  ] : [];
  const imp = [...imports].sort().map((i) => `import ${i};`);
  const body = [
    `package ${clientPkg};`, ``, ...imp, ``,
    `/**`,
    ` * Typed client of the "${c.service}" service, generated by pso make:client from the contract "${c.name}" ${c.version}.`,
    ` * Calls go through PsoHttpClient: only services declared under pso.http.client.services are reached (declare "${c.service}" there with`,
    ` * its base URL, including the service's endpoint prefix, and its TLS settings); retries, the circuit breaker, size limits and`,
    ` * bearer forwarding follow that declaration. A non-2xx answer is a PsoHttpException ({@code e.isStatus(404)}).`,
    ` */`,
    `@Component`,
    `public class ${cls} {`, ``,
    `    public static final String SERVICE = "${c.service}";`, ``,
    `    private final PsoHttpClient http;`, ``,
    `    public ${cls}(PsoHttpClient http) {`, `        this.http = http;`, `    }`, ``,
    ...methods,
    ...helper,
  ];
  while (body[body.length - 1] === "") body.pop();
  body.push(`}`, ``);
  files[`${dir(clientPkg)}/${cls}.java`] = stamp(body.join("\n"), c, "//");
  return files;
}

// ---------------------------------------------------------------------------------------------------------------- command

/** Refuses (before anything is written) to replace a file that is not an untouched earlier generation, unless --force. */
export function guard(root: string, files: Record<string, string>, force: boolean): string[] {
  const conflicts: string[] = [];
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, ...rel.split("/"));
    if (!existsSync(abs)) continue;
    const existing = readFileSync(abs, "utf8");
    if (existing === text || untouched(existing)) continue;
    conflicts.push(rel);
  }
  if (conflicts.length && !force) throw new CliError(`Nothing was written: these files exist and were not generated by this command, or were edited since:\n${conflicts.map((c) => `  ${c}`).join("\n")}`, "Keep your changes elsewhere and pass --force to replace them, or choose another --module");
  return conflicts;
}

function registerProvider(root: string, plan: Plan, mod: string, cls: string, spec: string): void {
  const rel = modulePaths(root).module(mod);
  let text = reader(root, plan)(rel);
  if (text === undefined) throw new CliError(`Module "${mod}" does not exist`, `Run \`pso make:module ${mod}\` first`);
  text = addNamedImport(text, spec, [cls]);
  text = addToArrayProperty(text, "providers", cls, { alreadyHas: (e) => e.getText() === cls, inline: true });
  if (text !== reader(root, emptyPlan())(rel)) plan.update[rel] = text;
}

/**
 * Where a missing contract of `target` goes. Spring Boot and Node projects have a contract folder (pso make:contract writes there); the
 * other runtimes have none, so their contract lives in the orchestrator's folder, written by hand with "service": "<target>".
 */
export function contractHint(ctx: Ctx, target: string): string {
  const root = findWorkspaceRoot(ctx.cwd);
  const ws = root ? loadWorkspace(root).config : undefined;
  const svc = ws?.services.find((x) => x.name === target);
  if (!ws || !svc || svc.runtime === "spring-boot" || svc.runtime === "node") return `Create one first: pso make:contract <name> --service ${target} (or pso make:resource), then add its schemas`;
  const folders = root ? orchestratorsOf(ws).map((o) => `${relative(root, orchestratorComponentDir(join(root, ...o.path.split("/")), "contracts")).split("\\").join("/")}/`) : [];
  const folder = folders.length ? folders.join(" or ") : "the contracts folder of the orchestrator";
  return `"${target}" is a ${svc.runtime} service, which has no contract folder of its own: write <name>.contract.json with "service": "${target}" in ${folder}`;
}

export function pickContract(ctx: Ctx, target: string): FoundContract | undefined {
  const root = findWorkspaceRoot(ctx.cwd);
  if (!root) return undefined;
  const all = findContracts(root, target);
  const wanted = str(ctx.flags["contract"]);
  if (wanted !== undefined) {
    const c = all.find((x) => x.contract.name === wanted);
    if (!c) throw new CliError(`No contract "${wanted}" for service "${target}"`, all.length ? `Contracts of "${target}": ${all.map((x) => x.contract.name).join(", ")}` : contractHint(ctx, target));
    return c;
  }
  if (all.length > 1) throw new CliError(`Service "${target}" has ${all.length} contracts: choose one with --contract`, all.map((x) => `${x.contract.name}  (${x.file})`).join("\n"));
  return all[0];
}

export function makeClientCommand(): Command {
  return {
    usage: "pso make:client <service> [--service <project>] [--module <module>] [--contract <name>] [--dry-run] [--force] [--json]",
    summary: "Generate a typed client of another service from its contract (*.contract.json): request/response types and one method per operation. Orchestrator: an UpstreamClient provider in --module; Spring (layered): a PsoHttpClient @Component and records in infrastructure/client; ASP.NET Core: records and an IPsoServiceClient client in Clients/ (registered in Program.cs); Laravel: readonly DTOs and a ServiceClient client in app/Clients; FastAPI: Pydantic models and an async client in app/clients; Django: dataclasses and a sync client in clients/. Regeneration replaces only files nobody edited",
    next: "declare the service where calls are made (ROUTES metadata.services in the orchestrator, pso.http.client.services in Spring, PSO_UPSTREAM_<NAME> in the native runtimes), then `pso validate`",
    run(ctx) {
      const target = ctx.positionals[0];
      if (!target) throw new CliError("Missing the name of the service to call");
      if (!NAME_PATTERNS.kebab.test(target)) throw new CliError(`Invalid service name "${target}"`, "Use the workspace name of the service, e.g. orders");
      const p = resolveProject(ctx);
      const found = pickContract(ctx, target);
      const force = ctx.flags["force"] === true, dryRun = ctx.flags["dry-run"] === true;
      if (p.runtime === "node") {
        if (!found) throw new CliError(`No contract describes service "${target}"`, contractHint(ctx, target));
        const c = check(found, "node");
        const P = modulePaths(p.root);
        if (!P.modular) throw new CliError("make:client needs the modular orchestrator structure", "`pso structure:inspect` shows how to migrate");
        const mod = str(ctx.flags["module"]);
        if (!mod) throw new CliError("In the orchestrator a client belongs to a module", `pso make:client ${target} --module <module>`);
        if (!NAME_PATTERNS.kebab.test(mod)) throw new CliError(`Invalid module name "${mod}"`);
        const g = tsClientFiles(c, P, mod);
        guard(p.root, { [g.types.rel]: g.types.text, [g.client.rel]: g.client.text }, force);
        const plan = emptyPlan();
        for (const f of [g.types, g.client]) { const prev = reader(p.root, plan)(f.rel); plan[prev === undefined ? "create" : "update"][f.rel] = f.text; }
        registerProvider(p.root, plan, mod, g.client.cls, P.importOf(P.module(mod), g.client.rel));
        const code = runPlan(ctx, p.root, plan);
        if (code === 0 && !dryRun && ctx.flags["json"] !== true) ctx.print(`\nfrom ${found.file} (${c.name} ${c.version}). Routes that call it declare the service: metadata: { services: ["${target}"] }`);
        return code;
      }
      if (isNativeClientRuntime(p.runtime)) {
        if (!found) throw new CliError(`No contract describes service "${target}"`, contractHint(ctx, target));
        const c = check(found, p.runtime);
        const g = nativeClientPlan(p.runtime, c, p.root);
        guard(p.root, g.files, force);
        const code = writeAll(ctx, p.root, { ...g.files, ...g.updates }, dryRun);
        if (code === 0 && ctx.flags["json"] !== true) {
          for (const n of g.notes) ctx.print(`note: ${n}`);
          if (!dryRun) ctx.print(`\nfrom ${found.file} (${c.name} ${c.version}). Declare it: PSO_UPSTREAM_${target.toUpperCase().replace(/[^A-Z0-9]/g, "_")}=<host>:<port> (and its TLS settings)`);
        }
        return code;
      }
      if (p.runtime !== "spring-boot") return COMMAND_FALLBACK(ctx, p.runtime);
      const st = springStructure(p.root);
      requireConsistent(st.finding, "the service");
      if (!found) {
        // no contract: the skeleton of earlier versions (a client on PsoHttpClient that you complete)
        const { files } = makeFiles(p.runtime, "client", target, p.root, {});
        guard(p.root, files, force);
        const code = writeAll(ctx, p.root, files, dryRun);
        if (code === 0 && ctx.flags["json"] !== true) ctx.print(`\nnote: no contract describes "${target}", so this is a skeleton. With a contract (pso make:contract ... --service ${target}, plus its schemas) the client is generated with typed methods`);
        return code;
      }
      if (st.layout.structure !== "layered") throw new CliError("make:client needs the layered Spring structure (infrastructure/client)", "`pso structure:inspect` shows how to migrate");
      const c = check(found, "spring-boot");
      const files = springClientFiles(c, st.pkg);
      guard(p.root, files, force);
      const code = writeAll(ctx, p.root, files, dryRun);
      if (code === 0 && !dryRun && ctx.flags["json"] !== true) ctx.print(`\nfrom ${found.file} (${c.name} ${c.version}). Declare it: pso.http.client.services.${target}.base-url`);
      return code;
    },
  };
}

function writeAll(ctx: Ctx, root: string, files: Record<string, string>, dryRun: boolean): number {
  // the guard already refused edited files: what remains is new, unchanged or an untouched earlier generation
  const results = writeFiles(root, files, { dryRun, force: true });
  emit(ctx, { dryRun, files: results }, results.map((r) => `${dryRun ? "[dry-run] " : ""}${r.action.padEnd(10)} ${r.path}`).join("\n"));
  return 0;
}

const COMMAND_FALLBACK = (_ctx: Ctx, runtime: string): number => {
  throw new CliError(`make:client has no generator for ${runtime} services; they call others through their SDK's service client`, "See backends/service-to-service in the documentation");
};
