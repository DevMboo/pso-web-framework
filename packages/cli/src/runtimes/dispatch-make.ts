import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CliError, writeFiles } from "../fsx.ts";
import type { NativeRuntime } from "./integrations.ts";
import { nativeMakeFiles } from "./generators.ts";

/**
 * make:dispatch-event and make:dispatch-handler for the native runtimes: the same contract files as Spring (dispatch/<service>.events.json,
 * src/<Project>/dispatch for .NET) and each runtime's own consumer (IDispatchHandler, a Laravel handler class, @pso.handler, @handler),
 * registered where the generated service registers consumers.
 */
const pascal = (k: string): string => k.split("-").map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");

export function eventsFileOf(dir: string, runtime: NativeRuntime, service: string): string {
  if (runtime === "dotnet") {
    const proj = readdirSync(join(dir, "src")).find((d) => existsSync(join(dir, "src", d, `${d}.csproj`)));
    if (!proj) throw new CliError(`${service}: src/<Project>/<Project>.csproj not found`);
    return `src/${proj}/dispatch/${service}.events.json`;
  }
  return `dispatch/${service}.events.json`;
}

export interface NativeEventSpec { name: string; version: number; channel: string; key?: string; consumeOnly: boolean; from?: string; schema: Record<string, unknown> }

/** Adds the declaration to the service's events file; returns the files to write (relative to the service). */
export function nativeDispatchEvent(dir: string, runtime: NativeRuntime, service: string, spec: NativeEventSpec): Record<string, string> {
  const rel = eventsFileOf(dir, runtime, service);
  const abs = join(dir, ...rel.split("/"));
  const doc = existsSync(abs) ? (JSON.parse(readFileSync(abs, "utf8")) as { events: Array<Record<string, unknown>> }) : { events: [] };
  doc.events ??= [];
  if (doc.events.some((e) => e["name"] === spec.name && Number(e["version"]) === spec.version)) throw new CliError(`${spec.name} version ${spec.version} is already declared in ${rel}`, "A published contract is never edited in place: declare the next --version for a change");
  doc.events.push({ name: spec.name, version: spec.version, channel: spec.channel, ...(spec.key ? { key: spec.key } : {}), compatibility: "full", ...(spec.consumeOnly ? { publish: false } : {}), ...(spec.from ? { from: spec.from } : {}), schema: spec.schema });
  return { [rel]: JSON.stringify(doc, null, 2) + "\n" };
}

/** The consumer module of a Rust service (src/consumers/<event>.rs), declared in src/consumers/mod.rs and listed in src/app/dispatch.rs. */
function rustDispatchHandler(dir: string, event: string, o: { group?: string; dryRun: boolean; force: boolean }): { files: string[]; notes: string[] } {
  const mod = event.replace(/[.-]/g, "_");
  const rel = `src/consumers/${mod}.rs`;
  if (existsSync(join(dir, ...rel.split("/"))) && !o.force) throw new CliError(`${rel} already exists`, "Pass --force to replace it, or edit it by hand");
  const options = o.group ? `HandlerOptions { group: Some("${o.group}".to_owned()), ..HandlerOptions::default() }` : "HandlerOptions::default()";
  const files: Record<string, string> = {
    [rel]: `//! The consumer of \`${event}\`. PSO claims each event id before the handler runs, so a redelivered event is handled once; an error is
//! retried (\`PSO_DISPATCH_RETRY_*\`), then the event goes to \`<channel>.dlq\` with the error's kind as the reason.

use pso::json::Value;
use pso::{ConsumeContext, Context, Dispatch, DispatchError, HandlerError, HandlerOptions, Pool};

/// Registers the consumer (listed in \`crate::app::dispatch\`).
///
/// # Errors
/// \`${event}\` is not declared in \`dispatch/*.events.json\`.
pub fn register(dispatch: &Dispatch, context: &Context) -> Result<(), DispatchError> {
    let db = context.db.clone();
    dispatch.handle("${event}", ${options}, move |payload: Value, event: ConsumeContext| {
        let db = db.clone();
        async move { handle(&db, &payload, &event).await }
    })
}

/// Handles one event: the payload was validated against its declared schema. \`event.verified_source\` is the publisher only when
/// its signature verified; never decide on \`event.envelope.source\`. An event published from here takes \`event.publish_options()\`
/// and a call to another service \`Caller::traced(&event.envelope.correlation_id, &event.traceparent, event.trace_state.as_deref())\`,
/// so both join this attempt's span.
///
/// # Errors
/// What makes the event worth retrying; return \`HandlerError::new("kind")\` with a short reason (never the payload).
async fn handle(db: &Pool, payload: &Value, event: &ConsumeContext) -> Result<(), HandlerError> {
    // the work of this event: read the payload and change the data on this connection (in a transaction when it writes twice)
    let _connection = db.get().await?;
    let _ = (payload, event);
    Ok(())
}
`,
  };
  const notes: string[] = [];
  const modFile = join(dir, "src", "consumers", "mod.rs");
  const modText = existsSync(modFile) ? readFileSync(modFile, "utf8") : "//! The PSO Dispatch consumers: one file per consumed event, written by `pso make:dispatch-handler <event>` and registered in\n//! `crate::app::dispatch`.\n";
  if (!new RegExp(`^pub mod ${mod};`, "m").test(modText)) files["src/consumers/mod.rs"] = `${modText.replace(/\s*$/, "")}${/^pub mod /m.test(modText) ? "\n" : "\n\n"}pub mod ${mod};\n`;
  const regFile = join(dir, "src", "app", "dispatch.rs");
  const reg = `    crate::consumers::${mod}::register,`;
  const regText = existsSync(regFile) ? readFileSync(regFile, "utf8") : undefined;
  if (regText === undefined || !regText.includes("// pso:dispatch-consumers")) notes.push(`list it in the consumers the service registers: ${reg.trim()}`);
  else if (!regText.includes(reg)) files["src/app/dispatch.rs"] = regText.replace(/^([ \t]*\/\/ pso:dispatch-consumers)/m, `${reg}\n$1`);
  const results = writeFiles(dir, files, { dryRun: o.dryRun, force: true });
  return { files: results.map((r) => `${r.action ?? ""} ${r.path ?? ""}`.trim()), notes };
}

interface DeclaredEvent { name?: string; version?: number; schema?: { properties?: Record<string, { type?: string | string[] }>; required?: string[] } }

/** The declaration of `event` in the service's events file (its highest version), or undefined. */
function declared(dir: string, runtime: NativeRuntime, service: string, event: string): DeclaredEvent | undefined {
  try {
    const abs = join(dir, ...eventsFileOf(dir, runtime, service).split("/"));
    const all = ((JSON.parse(readFileSync(abs, "utf8")) as { events?: DeclaredEvent[] }).events ?? []).filter((e) => e.name === event);
    return all.sort((a, b) => Number(b.version ?? 1) - Number(a.version ?? 1))[0];
  } catch { return undefined; }
}

const CS_TYPE: Readonly<Record<string, string>> = { string: "string", integer: "long", number: "decimal", boolean: "bool" };

/**
 * The C# payload record of a declared event: one positional property per declared field, in the declared order, optional ones nullable.
 * Properties are PascalCase; the JSON stays camelCase (the PSO SDK reads payloads with the web defaults of System.Text.Json).
 */
export function csharpPayloadRecord(name: string, schema: DeclaredEvent["schema"]): string {
  const required = new Set(schema?.required ?? []);
  const params = Object.entries(schema?.properties ?? {}).map(([field, def]) => {
    // an optional field is declared as ["<type>", "null"]
    const types = Array.isArray(def.type) ? def.type : [def.type ?? ""];
    const nullable = !required.has(field) || types.includes("null");
    const t = CS_TYPE[types.find((x) => x !== "null") ?? ""] ?? "System.Text.Json.JsonElement";
    return `${t}${nullable ? "?" : ""} ${field.charAt(0).toUpperCase()}${field.slice(1)}`;
  });
  return `public sealed record ${name}(${params.join(", ")});`;
}

/** The consumer of a declared event, generated and registered. Returns what was written and what the developer still has to do. */
export function nativeDispatchHandler(dir: string, runtime: NativeRuntime, service: string, event: string, o: { group?: string; dryRun: boolean; force: boolean }): { files: string[]; notes: string[] } {
  const decl = declared(dir, runtime, service, event);
  if (!decl) throw new CliError(`${service} does not declare ${event}`, `Declare it first: pso make:dispatch-event ${event} --consume-only --service ${service} (the producer's declaration, with publish: false)`);
  if (runtime === "rust") return rustDispatchHandler(dir, event, o);
  const base = event.replace(/\./g, "-");
  const files = nativeMakeFiles(runtime, "dispatch-handler", base, dir);
  const g = o.group ? o.group : undefined;
  for (const [k, v] of Object.entries(files)) {
    files[k] = v.replaceAll('"<event.name>"', g && (runtime === "fastapi" || runtime === "django") ? `"${event}", group="${g}"` : `"${event}"`).replaceAll("'<event.name>'", `'${event}'`).replaceAll("&lt;event.name&gt;", event).replaceAll("<event.name>", event);
  }
  const notes: string[] = [];
  const edit = (rel: string, fn: (t: string) => string | undefined, manual: string) => {
    const abs = join(dir, ...rel.split("/"));
    const t = existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
    const next = t === undefined ? undefined : fn(t);
    if (next === undefined) notes.push(manual); else if (next !== t) files[rel] = next;
  };
  const P = pascal(base);
  if (runtime === "dotnet") {
    // the payload record carries the declared fields (the generic template has a placeholder Id)
    for (const [k, v] of Object.entries(files)) files[k] = v.replace(`public sealed record ${P}(string Id);`, () => csharpPayloadRecord(P, decl.schema));
    const proj = eventsFileOf(dir, runtime, service).split("/")[1]!;
    const reg = `pso.AddHandler<${proj}.Dispatch.${P}Handler, ${proj}.Dispatch.${P}>("${event}"${g ? `, "${g}"` : ""});`;
    edit(`src/${proj}/Program.cs`, (t) => (t.includes(`${P}Handler`) ? t : /^var pso = builder\.AddPso\(\);\r?$/m.test(t) ? t.replace(/^var pso = builder\.AddPso\(\);\r?$/m, (m) => `${m}\n${reg}`) : undefined), `register it in Program.cs: ${reg}`);
  } else if (runtime === "laravel") {
    const reg = `$this->app->make(\\Pso\\Laravel\\Handlers::class)->on('${event}', \\App\\Dispatch\\${P}Handler::class${g ? `, '${g}'` : ""});`;
    edit("app/Providers/AppServiceProvider.php", (t) => (t.includes(`${P}Handler::class`) ? t : /public function boot\(\): void\r?\n {4}\{\r?\n/.test(t) ? t.replace(/public function boot\(\): void\r?\n {4}\{\r?\n/, (m) => `${m}        ${reg}\n`) : undefined), `register it in AppServiceProvider::boot(): ${reg}`);
  } else if (runtime === "fastapi") {
    const mod = Object.keys(files)[0]!.replace(/\.py$/, "").replace(/\//g, ".");
    const pkgName = mod.slice(0, mod.lastIndexOf(".")), leaf = mod.slice(mod.lastIndexOf(".") + 1);
    // `from ... import ...`: a plain `import app.dispatch.x` would rebind the name `app` (the FastAPI application) to the package
    const line = `from ${pkgName} import ${leaf}`;
    edit("app/main.py", (t) => (t.includes(line) ? t : `${t.replace(/\s*$/, "")}\n\n${line}  # noqa: E402,F401 - registers the Dispatch consumer on the application's PSO instance\n`), `add "${line}" at the end of app/main.py`);
  }
  if (runtime === "django" && Object.keys(files).some((f) => existsSync(join(dir, ...f.split("/")))) && !o.force) {
    throw new CliError(`${Object.keys(files)[0]} already exists`, `Add the consumer to it by hand: @handler("${event}") on a function (payload, ctx), or pass --force to replace the file`);
  }
  const results = writeFiles(dir, files, { dryRun: o.dryRun, force: true });
  return { files: results.map((r) => `${r.action ?? ""} ${r.path ?? ""}`.trim()), notes };
}
