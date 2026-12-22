import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ServiceDecl } from "@pso/core";
import { CliError } from "../fsx.ts";
import type { NativeRuntime } from "./integrations.ts";

/**
 * PSO Dispatch in the native runtimes (ASP.NET Core, Laravel, FastAPI, Django, Rust). Each SDK reads the neutral environment contract
 * (PSO_DISPATCH_ENABLED, PSO_DISPATCH_PROVIDER, PSO_DISPATCH_REDIS_URL...). The service records its choice in `dispatch/pso.dispatch.json`
 * (provider, enabled), which `pso dev` and the infrastructure topology turn into environment DEFAULTS: a variable an environment declares
 * explicitly always wins. Event contracts are the same JSON files as everywhere (`dispatch/*.events.json`).
 */
export const NATIVE_DISPATCH_FILE = "dispatch/pso.dispatch.json";
export type Provider = "redis" | "rabbitmq" | "kafka";
export interface NativeDispatchSettings { provider: Provider | "none"; enabled: boolean; outbox?: boolean }

export function readNativeDispatch(dir: string): NativeDispatchSettings | undefined {
  const f = join(dir, ...NATIVE_DISPATCH_FILE.split("/"));
  if (!existsSync(f)) return undefined;
  try {
    const j = JSON.parse(readFileSync(f, "utf8")) as Partial<NativeDispatchSettings>;
    const provider = j.provider === "redis" || j.provider === "rabbitmq" || j.provider === "kafka" ? j.provider : "none";
    return { provider, enabled: j.enabled === true, ...(j.outbox === true ? { outbox: true } : {}) };
  } catch { return undefined; }
}

/** The environment defaults a native service gets from its Dispatch declaration (empty when it has none). */
export function nativeDispatchEnv(dir: string): Record<string, string> {
  const s = readNativeDispatch(dir);
  if (!s) return {};
  return { PSO_DISPATCH_ENABLED: String(s.enabled && s.provider !== "none"), ...(s.provider !== "none" ? { PSO_DISPATCH_PROVIDER: s.provider } : {}), ...(s.outbox ? { PSO_DISPATCH_OUTBOX_ENABLED: "true" } : {}) };
}

const DOTNET_PKG: Record<Provider, { pkg: string; ns: string; call: string }> = {
  redis: { pkg: "Pso.Dispatch.Redis", ns: "Pso.Dispatch.Redis", call: "AddRedisDispatch" },
  rabbitmq: { pkg: "Pso.Dispatch.RabbitMQ", ns: "Pso.Dispatch.RabbitMQ", call: "AddRabbitMqDispatch" },
  kafka: { pkg: "Pso.Dispatch.Kafka", ns: "Pso.Dispatch.Kafka", call: "AddKafkaDispatch" },
};
/** The PHP client libraries (exact versions, locked by composer.lock); Kafka uses the rdkafka extension of the service image. */
const PHP_LIB: Record<Provider, [string, string]> = { redis: ["predis/predis", "3.8.2"], rabbitmq: ["php-amqplib/php-amqplib", "3.7.5"], kafka: ["ext-rdkafka", "*"] };

/** Refuses what the runtime cannot do yet: the experimental Rust runtime has Redis Streams and RabbitMQ (its own clients, part of the pso crate). */
export function requireNativeDispatch(runtime: NativeRuntime, service: string, provider?: Provider): void {
  if (runtime === "rust" && provider === "kafka") throw new CliError(`${service}: PSO Dispatch over ${provider} is not available in the experimental Rust runtime yet`, "Use redis or rabbitmq: pso dispatch:install redis --service " + service);
}

/** Which provider's client is a dependency of the project (null: none). */
export function installedNativeProvider(dir: string, runtime: NativeRuntime): Provider | null {
  // the pso crate carries the Redis and RabbitMQ clients: the recorded provider is the installed one
  if (runtime === "rust") { const p = readNativeDispatch(dir)?.provider; return p === undefined || p === "none" ? null : p; }
  const read = (...p: string[]): string => { const f = join(dir, ...p); return existsSync(f) ? readFileSync(f, "utf8") : ""; };
  const providers: Provider[] = ["redis", "rabbitmq", "kafka"];
  if (runtime === "dotnet") {
    const src = join(dir, "src");
    const csproj = existsSync(src) ? readdirSync(src).flatMap((d) => { const p = join(src, d); try { return readdirSync(p).filter((f) => f.endsWith(".csproj")).map((f) => readFileSync(join(p, f), "utf8")); } catch { return []; } }).join("\n") : "";
    return providers.find((p) => new RegExp(`<PackageReference\\s+Include="${DOTNET_PKG[p].pkg.replace(/\./g, "\\.")}"`).test(csproj)) ?? null;
  }
  if (runtime === "laravel") { const c = read("composer.json"); return providers.find((p) => c.includes(`"${PHP_LIB[p][0]}"`)) ?? null; }
  const py = read("pyproject.toml");
  return providers.find((p) => new RegExp(`"pso-sdk\\[[^\\]]*\\b${p}\\b[^\\]]*\\]==`).test(py)) ?? null;
}

/** The handlers a native service registers, read from its sources (event type, the class or function, the consumer group). */
export function nativeConsumers(dir: string, runtime: NativeRuntime): Array<{ event: string; target: string; file: string; group?: string }> {
  const out: Array<{ event: string; target: string; file: string; group?: string }> = [];
  const walk = (d: string, ext: RegExp): string[] => { if (!existsSync(d)) return []; const r: string[] = []; for (const n of readdirSync(d, { withFileTypes: true })) { if (["node_modules", "vendor", "bin", "obj", ".venv", ".pso", "storage", "tests"].includes(n.name)) continue; const p = join(d, n.name); if (n.isDirectory()) r.push(...walk(p, ext)); else if (ext.test(n.name)) r.push(p); } return r; };
  const relp = (f: string) => f.slice(dir.length + 1).replace(/\\/g, "/");
  // comments are not code: an example in a doc comment is not a registered handler
  const code = (f: string): string => { const t = readFileSync(f, "utf8"); return f.endsWith(".py") ? t.replace(/^\s*#.*$/gm, "") : t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, ""); };
  if (runtime === "dotnet") for (const f of walk(join(dir, "src"), /\.cs$/)) for (const m of code(f).matchAll(/AddHandler<\s*([\w.]+)\s*,[^>]*>\(\s*"([^"]+)"(?:\s*,\s*"([^"]*)")?/g)) out.push({ event: m[2]!, target: m[1]!, file: relp(f), ...(m[3] ? { group: m[3] } : {}) });
  if (runtime === "laravel") for (const f of walk(join(dir, "app"), /\.php$/).concat(walk(join(dir, "routes"), /\.php$/), walk(join(dir, "bootstrap"), /\.php$/))) for (const m of code(f).matchAll(/->on\(\s*'([^']+)'\s*,\s*([\w\\]+)::class(?:\s*,\s*'([^']*)')?/g)) out.push({ event: m[1]!, target: m[2]!, file: relp(f), ...(m[3] ? { group: m[3] } : {}) });
  // pso make:dispatch-handler writes one consumer per file in src/consumers/: dispatch.handle("<event>", HandlerOptions { group: .. })
  if (runtime === "rust") for (const f of walk(join(dir, "src"), /\.rs$/)) {
    const text = code(f);
    for (const m of text.matchAll(/\.handle\(\s*"([^"]+)"\s*,([\s\S]{0,300}?)\|/g)) { const g = /group:\s*Some\(\s*"([^"]*)"/.exec(m[2] ?? "")?.[1]; out.push({ event: m[1]!, target: relp(f).replace(/^src\//, "").replace(/\.rs$/, "").replace(/\//g, "::"), file: relp(f), ...(g ? { group: g } : {}) }); }
  }
  if (runtime === "fastapi" || runtime === "django") for (const f of walk(dir, /\.py$/)) {
    const text = code(f);
    for (const m of text.matchAll(/@(?:\w+\.)?handler\(\s*["']([^"']+)["']([^)]*)\)\s*\n\s*(?:async\s+)?def\s+(\w+)/g)) { const g = /group\s*=\s*["']([^"']*)["']/.exec(m[2] ?? "")?.[1]; out.push({ event: m[1]!, target: m[3]!, file: relp(f), ...(g ? { group: g } : {}) }); }
  }
  return out;
}

export interface NativeInstall { writes: Array<[string, string]>; changes: string[]; relock: boolean }

/** The file changes that install `provider` into a native service (nothing is written here). */
export function planNativeInstall(svc: ServiceDecl, dir: string, provider: Provider): NativeInstall {
  const runtime = svc.runtime as NativeRuntime;
  requireNativeDispatch(runtime, svc.name, provider);
  const writes: Array<[string, string]> = [];
  const changes: string[] = [];
  let relock = false;
  const current = installedNativeProvider(dir, runtime);
  if (current && current !== provider) throw new CliError(`${svc.name} already has the ${current} client`, `A service uses one provider. Run \`pso dispatch:remove --service ${svc.name}\` first, or migrate deliberately (see the provider migration guide)`);
  if (runtime === "dotnet") {
    const src = join(dir, "src", pascalOf(svc.name));
    const csprojFile = existsSync(src) ? readdirSync(src).find((f) => f.endsWith(".csproj")) : undefined;
    const programFile = join(src, "Program.cs");
    if (!csprojFile || !existsSync(programFile)) throw new CliError(`${svc.name}: src/${pascalOf(svc.name)}/*.csproj or Program.cs not found`, `Add the package ${DOTNET_PKG[provider].pkg} and call pso.${DOTNET_PKG[provider].call}() yourself`);
    const d = DOTNET_PKG[provider];
    const csproj = readFileSync(join(src, csprojFile), "utf8");
    if (!csproj.includes(`Include="${d.pkg}"`)) {
      const at = csproj.search(/\n\s*<PackageReference\s+Include="Pso\.AspNetCore"\s*\/>/);
      if (at < 0) throw new CliError(`${csprojFile} has no Pso.AspNetCore reference to anchor the Dispatch package`, `Add <PackageReference Include="${d.pkg}" /> yourself`);
      const line = /\n(\s*)<PackageReference\s+Include="Pso\.AspNetCore"\s*\/>/.exec(csproj.slice(at))!;
      const end = at + line[0].length;
      writes.push([join(src, csprojFile), `${csproj.slice(0, end)}\n${line[1]}<PackageReference Include="${d.pkg}" />${csproj.slice(end)}`]);
      changes.push(`src/${pascalOf(svc.name)}/${csprojFile}: + ${d.pkg} (version from Directory.Packages.props)`);
      relock = true;
    }
    let program = readFileSync(programFile, "utf8");
    if (!new RegExp(`^[ \\t]*pso\\.${d.call}\\(`, "m").test(program)) {
      const marker = /^[ \t]*\/\/ pso:dispatch-provider.*$/m;
      if (!marker.test(program)) throw new CliError("Program.cs has no `// pso:dispatch-provider` marker", `Call pso.${d.call}(); after builder.AddPso() yourself`);
      program = program.replace(marker, `pso.${d.call}(); // pso:dispatch-provider (the provider of this service; settings come from PSO_DISPATCH_*)`);
      if (!program.includes(`using ${d.ns};`)) program = program.replace(/^using Pso;\r?$/m, (m) => `${m}\nusing ${d.ns};`);
      writes.push([programFile, program]);
      changes.push(`src/${pascalOf(svc.name)}/Program.cs: pso.${d.call}()`);
    }
  } else if (runtime === "laravel") {
    const f = join(dir, "composer.json");
    const c = JSON.parse(readFileSync(f, "utf8")) as { require?: Record<string, string> };
    const [lib, ver] = PHP_LIB[provider];
    if (!c.require?.[lib]) {
      c.require = Object.fromEntries(Object.entries({ ...(c.require ?? {}), [lib]: ver }).sort(([a], [b]) => (a === "php" ? -1 : b === "php" ? 1 : a.startsWith("ext-") && !b.startsWith("ext-") ? -1 : !a.startsWith("ext-") && b.startsWith("ext-") ? 1 : a < b ? -1 : 1)));
      writes.push([f, JSON.stringify(c, null, 4) + "\n"]);
      changes.push(`composer.json: + ${lib} ${ver}${provider === "kafka" ? " (the rdkafka extension is part of the service image)" : ""}`);
      relock = provider !== "kafka";
    }
  } else if (runtime !== "rust") { // the pso crate of a Rust service carries the Redis and RabbitMQ clients: nothing to add
    const f = join(dir, "pyproject.toml");
    const t = readFileSync(f, "utf8");
    const m = /"pso-sdk(\[[^\]]*\])?==([^"]+)"/.exec(t);
    if (!m) throw new CliError("pyproject.toml has no exact pso-sdk dependency", `Add the extra yourself: "pso-sdk[${provider}]==<version>"`);
    if (!new RegExp(`\\b${provider}\\b`).test(m[1] ?? "")) {
      const extras = [...new Set([...(m[1] ? m[1].slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean) : []), provider])].sort();
      writes.push([f, t.replace(m[0], `"pso-sdk[${extras.join(",")}]==${m[2]}"`)]);
      changes.push(`pyproject.toml: pso-sdk[${extras.join(",")}] (the ${provider} client, locked in uv.lock)`);
      relock = true;
    }
  }
  const settingsFile = join(dir, ...NATIVE_DISPATCH_FILE.split("/"));
  const prev = readNativeDispatch(dir);
  if (!prev || prev.provider !== provider) {
    writes.push([settingsFile, JSON.stringify({ $comment: "PSO Dispatch of this service. Becomes PSO_DISPATCH_PROVIDER / PSO_DISPATCH_ENABLED defaults for pso dev and the infrastructure environments; an environment can still override them.", provider, enabled: prev?.enabled ?? false, ...(prev?.outbox ? { outbox: true } : {}) }, null, 2) + "\n"]);
    changes.push(`${NATIVE_DISPATCH_FILE}: provider ${provider} (enabled stays ${prev?.enabled ? "true" : "false"})`);
  }
  return { writes, changes, relock };
}

/** The changes that remove the provider client and disable Dispatch (event declarations and handlers stay). */
export function planNativeRemove(svc: ServiceDecl, dir: string): NativeInstall {
  const runtime = svc.runtime as NativeRuntime;
  requireNativeDispatch(runtime, svc.name);
  const p = installedNativeProvider(dir, runtime);
  const writes: Array<[string, string]> = []; const changes: string[] = [];
  let relock = false;
  if (p && runtime === "dotnet") {
    const src = join(dir, "src", pascalOf(svc.name));
    const csprojFile = readdirSync(src).find((f) => f.endsWith(".csproj"))!;
    const d = DOTNET_PKG[p];
    const csproj = readFileSync(join(src, csprojFile), "utf8");
    writes.push([join(src, csprojFile), csproj.replace(new RegExp(`\\r?\\n[ \\t]*<PackageReference\\s+Include="${d.pkg.replace(/\./g, "\\.")}"\\s*/>`), "")]);
    const programFile = join(src, "Program.cs");
    writes.push([programFile, readFileSync(programFile, "utf8").replace(new RegExp(`^[ \\t]*pso\\.${d.call}\\(\\);.*$`, "m"), "// pso:dispatch-provider (pso dispatch:install adds the provider of the workspace here, e.g. pso.AddRedisDispatch();)").replace(new RegExp(`^using ${d.ns.replace(/\./g, "\\.")};\\r?\\n`, "m"), "")]);
    changes.push(`${csprojFile}: - ${d.pkg}`, `Program.cs: - pso.${d.call}()`); relock = true;
  } else if (p && runtime === "laravel") {
    const f = join(dir, "composer.json");
    const c = JSON.parse(readFileSync(f, "utf8")) as { require?: Record<string, string> };
    delete c.require?.[PHP_LIB[p][0]];
    writes.push([f, JSON.stringify(c, null, 4) + "\n"]); changes.push(`composer.json: - ${PHP_LIB[p][0]}`); relock = p !== "kafka";
  } else if (p && runtime !== "rust") {
    const f = join(dir, "pyproject.toml");
    const t = readFileSync(f, "utf8");
    writes.push([f, t.replace(/"pso-sdk\[[^\]]*\]==/, `"pso-sdk==`)]); changes.push("pyproject.toml: pso-sdk without the provider extra"); relock = true;
  }
  const s = readNativeDispatch(dir);
  if (s && (s.enabled || s.provider !== "none")) { writes.push([join(dir, ...NATIVE_DISPATCH_FILE.split("/")), JSON.stringify({ provider: "none", enabled: false }, null, 2) + "\n"]); changes.push(`${NATIVE_DISPATCH_FILE}: dispatch disabled, provider none`); }
  return { writes, changes, relock };
}

const pascalOf = (kebab: string): string => kebab.split("-").map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
