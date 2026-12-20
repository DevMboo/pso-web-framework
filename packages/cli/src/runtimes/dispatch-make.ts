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

function declared(dir: string, runtime: NativeRuntime, service: string, event: string): boolean {
  try {
    const abs = join(dir, ...eventsFileOf(dir, runtime, service).split("/"));
    return (JSON.parse(readFileSync(abs, "utf8")) as { events?: Array<{ name?: string }> }).events?.some((e) => e.name === event) ?? false;
  } catch { return false; }
}

/** The consumer of a declared event, generated and registered. Returns what was written and what the developer still has to do. */
export function nativeDispatchHandler(dir: string, runtime: NativeRuntime, service: string, event: string, o: { group?: string; dryRun: boolean; force: boolean }): { files: string[]; notes: string[] } {
  if (!declared(dir, runtime, service, event)) throw new CliError(`${service} does not declare ${event}`, `Declare it first: pso make:dispatch-event ${event} --consume-only --service ${service} (the producer's declaration, with publish: false)`);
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
