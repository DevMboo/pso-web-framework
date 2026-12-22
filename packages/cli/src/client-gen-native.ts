import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CliError } from "./fsx.ts";
import { pascal } from "./templates.ts";
import { methodName, refName, stamp, type SchemaDef, type ServiceContract, type TypeRef } from "./client-gen.ts";

/**
 * `pso make:client` for the native runtimes: the same contract model as the orchestrator / Spring generators, written in each runtime's
 * idiom on top of its SDK's service client (so discovery by name, TLS / mutual TLS, service credentials, retries, the circuit breaker and
 * the mapping of failures to upstream errors apply unchanged).
 *
 *   ASP.NET Core  src/<Project>/Clients/<Service>Client.cs        a client on IPsoServiceClient, registered in Program.cs (singleton)
 *                 src/<Project>/Clients/<Service>/<Type>.cs       one record / enum per schema (System.Text.Json)
 *   Laravel       app/Clients/<Service>Client.php                 a client on Pso\Laravel\ServiceClient (resolved by the container)
 *                 app/Clients/<Service>/<Type>.php                one readonly DTO (fromArray / toArray) or backed enum per schema
 *   FastAPI       app/clients/<service>.py                        Pydantic v2 models + an async client on pso.http.ServiceClient
 *   Django        clients/<service>.py                            dataclasses + a sync client on pso.http.SyncServiceClient
 *   Rust          src/clients/<service>.rs                        #[derive(Json)] types + a client on pso::ServiceClient (declared in
 *                                                                 src/clients/mod.rs and src/lib.rs)
 *
 * Every function here is pure: the output depends only on the contract (and the project / namespace name), so it is deterministic.
 */

export type NativeClientRuntime = "dotnet" | "laravel" | "fastapi" | "django" | "rust";
export const NATIVE_CLIENT_RUNTIMES: readonly NativeClientRuntime[] = ["dotnet", "laravel", "fastapi", "django", "rust"];

export interface NativeClientPlan {
  /** generated files (guarded: an edited one is a conflict) */
  files: Record<string, string>;
  /** project files the command creates or updates, by path (ASP.NET Core: Program.cs registers the client; Rust: the module declarations) */
  updates?: Record<string, string>;
  /** printed after the files */
  notes: string[];
}

const schemaNames = (c: ServiceContract): string[] => Object.keys(c.schemas ?? {}).sort();
const schemaOf = (c: ServiceContract, t: TypeRef): SchemaDef | undefined => (t.$ref ? c.schemas?.[refName(t.$ref)] : undefined);
const isEnumRef = (c: ServiceContract, t: TypeRef): boolean => !!schemaOf(c, t)?.enum;
const hasBody = (op: { method: string; request?: TypeRef }): boolean => op.request !== undefined || ["POST", "PUT", "PATCH"].includes(op.method.toUpperCase());
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim();
/** camelCase / PascalCase -> snake_case (createdAt -> created_at, orderID -> order_id). */
export const snake = (s: string): string => s.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
/** Splits a contract path into literal parts and parameter names: /orders/{id}/lines -> ["/orders/", {p:"id"}, "/lines"]. */
function pathParts(path: string): Array<string | { p: string }> {
  const out: Array<string | { p: string }> = [];
  let last = 0;
  for (const m of path.matchAll(/\{([A-Za-z][A-Za-z0-9]*)\}|:([A-Za-z][A-Za-z0-9]*)/g)) {
    if (m.index! > last) out.push(path.slice(last, m.index));
    out.push({ p: (m[1] ?? m[2])! });
    last = m.index! + m[0].length;
  }
  if (last < path.length) out.push(path.slice(last));
  return out;
}

export function nativeClientPlan(runtime: NativeClientRuntime, c: ServiceContract, projectDir: string): NativeClientPlan {
  if (runtime === "dotnet") {
    const src = join(projectDir, "src");
    const proj = existsSync(src) ? readdirSync(src).sort().find((d) => existsSync(join(src, d, `${d}.csproj`))) : undefined;
    if (!proj) throw new CliError("src/<Project>/<Project>.csproj not found in the service", "make:client writes into the project created by pso create service --runtime dotnet");
    const csproj = readFileSync(join(src, proj, `${proj}.csproj`), "utf8");
    const ns = /<RootNamespace>\s*([A-Za-z_][A-Za-z0-9_.]*)\s*<\/RootNamespace>/.exec(csproj)?.[1] ?? proj.replace(/[^A-Za-z0-9_.]/g, "_");
    const files = dotnetClientFiles(c, `src/${proj}`, ns);
    const cls = `${pascal(c.service)}Client`;
    const notes: string[] = [];
    const updates: Record<string, string> = {};
    const programRel = `src/${proj}/Program.cs`;
    const programAbs = join(projectDir, ...programRel.split("/"));
    const line = `builder.Services.AddSingleton<${ns}.Clients.${cls}>(); // typed client of "${c.service}" (pso make:client)`;
    if (existsSync(programAbs)) {
      const text = readFileSync(programAbs, "utf8");
      if (!text.includes(`<${ns}.Clients.${cls}>`) && !new RegExp(`\\b${cls}\\b`).test(text)) {
        const eol = text.includes("\r\n") ? "\r\n" : "\n";
        const m = /^.*\bbuilder\.AddPso\([^\n]*$/m.exec(text);
        if (m) {
          const at = m.index + m[0].replace(/\r$/, "").length;
          updates[programRel] = text.slice(0, at) + eol + line + text.slice(at);
        } else notes.push(`Program.cs has no builder.AddPso() line: register the client yourself: ${line}`);
      }
    } else notes.push(`${programRel} not found: register the client yourself: ${line}`);
    return { files, updates, notes };
  }
  if (runtime === "laravel") return { files: laravelClientFiles(c), notes: [] };
  if (runtime === "rust") return rustClientPlan(c, projectDir);
  if (runtime === "fastapi") return { files: { [`app/clients/${pyModule(c.service)}.py`]: fastapiClientFile(c) }, notes: [] };
  return { files: { [`clients/${pyModule(c.service)}.py`]: djangoClientFile(c) }, notes: [] };
}

// ---------------------------------------------------------------------------------------------------------------- C# (ASP.NET Core)

const CS_RESERVED = new Set("abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while".split(" "));
const csId = (n: string): string => (CS_RESERVED.has(n) ? `@${n}` : n);
/** A parameter of a generated method: never one of the method's own names. */
const csParam = (n: string): string => (["headers", "bearer", "ct", "body", "request", "client"].includes(n) ? `${n}Value` : csId(n));
/** A PHP variable (with its $) for a parameter of a generated method: never one of the method's own names. */
const phpVar = (n: string): string => `$${["headers", "bearer", "body", "data", "this"].includes(n) ? `${n}Value` : n}`;
const csDoc = (text: string, indent: string): string[] => [`${indent}/// <summary>${oneLine(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</summary>`];
const upper = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
/** System namespaces first, then the others (dotnet format's default order). */
const csUsings = (u: Set<string>): string[] => [...u].sort((a, b) => { const sa = a === "System" || a.startsWith("System."), sb = b === "System" || b.startsWith("System."); return sa !== sb ? (sa ? -1 : 1) : a < b ? -1 : a > b ? 1 : 0; });

function csType(t: TypeRef | undefined, u: Set<string>): string {
  if (!t) { u.add("System.Text.Json"); return "JsonElement?"; }
  let s: string;
  if (t.$ref) s = refName(t.$ref);
  else if (t.type === "array") s = `IReadOnlyList<${csType(t.items, u)}>`;
  else if (t.type === "boolean") s = "bool";
  else if (t.type === "integer") s = t.format === "int64" ? "long" : "int";
  else if (t.type === "number") s = t.format === "decimal" ? "decimal" : "double";
  else if (t.type === "string") s = t.format === "uuid" ? "Guid" : t.format === "date" ? "DateOnly" : t.format === "date-time" ? "DateTimeOffset" : t.format === "decimal" ? "decimal" : "string";
  else { u.add("System.Text.Json"); s = "JsonElement"; }
  return t.nullable && !s.endsWith("?") ? `${s}?` : s;
}
const nullableCs = (s: string): string => (s.endsWith("?") ? s : `${s}?`);
/** A string-encoded decimal anywhere in the type (the property then reads and writes numbers as strings). */
const stringDecimal = (t: TypeRef | undefined): boolean => !!t && ((t.type === "string" && t.format === "decimal") || stringDecimal(t.items));

export function dotnetClientFiles(c: ServiceContract, projectRel: string, ns: string): Record<string, string> {
  const files: Record<string, string> = {};
  const svc = pascal(c.service);
  const cls = `${svc}Client`;
  const typesNs = `${ns}.Clients.${svc}`;
  for (const n of schemaNames(c)) {
    const s = c.schemas![n]!;
    const u = new Set<string>(["System.Text.Json.Serialization"]);
    const body: string[] = [];
    if (s.enum) {
      body.push(...csDoc(s.description ?? `"${n}" of the ${c.service} API (contract ${c.name} ${c.version}).`, ""));
      body.push(`[JsonConverter(typeof(JsonStringEnumConverter<${n}>))]`, `public enum ${n}`, `{`, ...s.enum.map((v) => `    ${csId(v)},`), `}`);
    } else {
      body.push(...csDoc(s.description ?? `"${n}" of the ${c.service} API (contract ${c.name} ${c.version}).`, ""), `public sealed record ${n}`, `{`);
      const req = new Set(s.required ?? []);
      const props = Object.entries(s.properties ?? {});
      props.forEach(([p, t], i) => {
        let name = upper(p);
        if (name === n) name = `${name}Value`;
        const required = req.has(p);
        let type = csType(t, u);
        if (!required) type = nullableCs(type);
        if (t.description) body.push(...csDoc(t.description, "    "));
        body.push(`    [JsonPropertyName("${p}")]`);
        if (!required) body.push(`    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]`);
        if (stringDecimal(t)) body.push(`    [JsonNumberHandling(JsonNumberHandling.AllowReadingFromString | JsonNumberHandling.WriteAsString)]`);
        body.push(`    public ${required ? "required " : ""}${type} ${csId(name)} { get; init; }`);
        if (i < props.length - 1) body.push(``);
      });
      body.push(`}`);
    }
    const using = csUsings(u).map((x) => `using ${x};`);
    files[`${projectRel}/Clients/${svc}/${n}.cs`] = stamp([...using, ``, `namespace ${typesNs};`, ``, ...body, ``].join("\n"), c, "//");
  }

  const u = new Set<string>(["System.Globalization", "System.Net", "System.Net.Http.Json", "System.Text.Json", "Pso.Http"]);
  if (schemaNames(c).length) u.add(typesNs);
  const methods: string[] = [];
  let needsQuery = false, needsSegment = false;
  for (const op of c.operations) {
    const name = `${upper(methodName(op.id))}Async`;
    const args: string[] = [];
    const parts = pathParts(op.path);
    for (const part of parts) if (typeof part !== "string") { args.push(`object ${csParam(part.p)}`); needsSegment = true; }
    const body = hasBody(op);
    if (body) args.push(`${op.request !== undefined ? csType(op.request, u) : "object?"} body`);
    const q = Object.entries(op.query ?? {});
    for (const [k, t] of q) args.push(`${nullableCs(csType(t, u))} ${csParam(k)} = null`);
    args.push(`IReadOnlyDictionary<string, string>? headers = null`, `string? bearer = null`, `CancellationToken ct = default`);
    const ret = csType(op.response, u);
    let path = parts.map((x) => (typeof x === "string" ? x.replace(/[{}]/g, (b) => b + b) : `{Segment(${csParam(x.p)})}`)).join("");
    path = parts.some((x) => typeof x !== "string") ? `$"${path}"` : JSON.stringify(op.path);
    if (q.length) { needsQuery = true; path = `${path} + Query(${q.map(([k]) => `("${k}", ${csParam(k)})`).join(", ")})`; }
    methods.push(
      ...csDoc(op.description ?? `${op.method.toUpperCase()} ${op.path} (operation "${op.id}").`, "    "),
      `    public async Task<${ret}> ${name}(${args.join(", ")})`,
      `    {`,
      `        using var request = new HttpRequestMessage(${httpMethodCs(op.method)}, ${path});`,
      ...(body ? [`        request.Content = JsonContent.Create(body, options: Json);`] : []),
      `        return await Read<${ret}>(await Send(request, headers, bearer, ct), ct);`,
      `    }`,
      ``,
    );
  }
  const helpers: string[] = [
    `    private async Task<HttpResponseMessage> Send(HttpRequestMessage request, IReadOnlyDictionary<string, string>? headers, string? bearer, CancellationToken ct)`,
    `    {`,
    `        foreach (var (name, value) in headers ?? new Dictionary<string, string>()) request.Headers.TryAddWithoutValidation(name, value);`,
    `        return await client.SendAsync(Service, request, bearer, ct);`,
    `    }`,
    ``,
    `    private static async Task<T> Read<T>(HttpResponseMessage response, CancellationToken ct)`,
    `    {`,
    `        using (response)`,
    `        {`,
    `            if (response.StatusCode == HttpStatusCode.NoContent || response.Content.Headers.ContentLength == 0) return default!;`,
    `            return (await response.Content.ReadFromJsonAsync<T>(Json, ct))!;`,
    `        }`,
    `    }`,
    ``,
    `    private static string Text(object value) => value switch`,
    `    {`,
    `        bool b => b ? "true" : "false",`,
    `        DateOnly d => d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture),`,
    `        DateTimeOffset t => t.ToString("O", CultureInfo.InvariantCulture),`,
    `        IFormattable f => f.ToString(null, CultureInfo.InvariantCulture),`,
    `        _ => value.ToString() ?? "",`,
    `    };`,
    ...(needsSegment ? [``, `    private static string Segment(object value) => Uri.EscapeDataString(Text(value));`] : []),
    ...(needsQuery ? [
      ``,
      `    /// <summary>The query string of the parameters that have a value ("" when none has).</summary>`,
      `    private static string Query(params (string Name, object? Value)[] parameters)`,
      `    {`,
      `        var parts = parameters.Where(p => p.Value is not null).Select(p => Uri.EscapeDataString(p.Name) + "=" + Uri.EscapeDataString(Text(p.Value!))).ToArray();`,
      `        return parts.Length == 0 ? "" : "?" + string.Join('&', parts);`,
      `    }`,
    ] : []),
  ];
  const client = [
    ...csUsings(u).map((x) => `using ${x};`), ``,
    `namespace ${ns}.Clients;`, ``,
    `/// <summary>`,
    `/// Typed client of the "${c.service}" service, generated by pso make:client from the contract "${c.name}" ${c.version}. Every call goes through`,
    `/// IPsoServiceClient: the service is found by name (PSO_UPSTREAM_${c.service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}, no URL here), TLS / mutual TLS, service`,
    `/// credentials, retries and the circuit breaker apply, correlation and trace travel with the call. A failed call is a PsoUpstreamException`,
    `/// whose Kind is a PSO problem kind (upstream_not_found, upstream_conflict, upstream_rejected, upstream_unavailable, ...): letting it`,
    `/// propagate answers the matching problem. Registered as a singleton in Program.cs; inject it where it is needed.`,
    `/// </summary>`,
    `public sealed class ${cls}(IPsoServiceClient client)`,
    `{`,
    `    /// <summary>The workspace name of the service.</summary>`,
    `    public const string Service = "${c.service}";`, ``,
    `    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);`, ``,
    ...methods,
    ...helpers,
    `}`, ``,
  ];
  files[`${projectRel}/Clients/${cls}.cs`] = stamp(client.join("\n"), c, "//");
  return files;
}
const httpMethodCs = (m: string): string => {
  const k = m.toUpperCase();
  return ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(k) ? `HttpMethod.${k.charAt(0)}${k.slice(1).toLowerCase()}` : `new HttpMethod("${k}")`;
};

// ---------------------------------------------------------------------------------------------------------------- PHP (Laravel)

const phpDocText = (s: string): string => oneLine(s).replace(/\*\//g, "* /");
function phpType(t: TypeRef | undefined): string {
  if (!t) return "mixed";
  let s: string;
  if (t.$ref) s = refName(t.$ref);
  else if (t.type === "array") s = "array";
  else if (t.type === "boolean") s = "bool";
  else if (t.type === "integer") s = "int";
  else if (t.type === "number") s = t.format === "decimal" ? "string" : "float";
  else if (t.type === "string") s = t.format === "date" || t.format === "date-time" ? "\\DateTimeImmutable" : "string";
  else return "mixed";
  return t.nullable ? `?${s}` : s;
}
function phpDocType(t: TypeRef | undefined): string {
  if (!t) return "mixed";
  const base = t.type === "array" && !t.$ref ? `list<${phpDocType(t.items)}>` : phpType({ ...t, nullable: false });
  return t.nullable ? `${base}|null` : base;
}
const needsDoc = (t: TypeRef | undefined): boolean => !!t && (t.type === "array" && !t.$ref);
function phpDecode(c: ServiceContract, t: TypeRef | undefined, e: string, depth = 0): string {
  if (!t) return e;
  let out: string;
  if (t.$ref) out = isEnumRef(c, t) ? `${refName(t.$ref)}::from(${e})` : `${refName(t.$ref)}::fromArray(${e})`;
  else if (t.type === "array") out = `array_values(array_map(static fn (mixed $v${depth}) => ${phpDecode(c, t.items, `$v${depth}`, depth + 1)}, ${e}))`;
  else if (t.type === "string" && (t.format === "date" || t.format === "date-time")) out = `new \\DateTimeImmutable(${e})`;
  else if (t.type === "number") out = t.format === "decimal" ? `(string) ${e}` : `(float) ${e}`;
  else if (t.type === "string" && t.format === "decimal") out = `(string) ${e}`;
  else return e;
  return t.nullable ? `${e} === null ? null : ${out}` : out;
}
function phpEncode(c: ServiceContract, t: TypeRef | undefined, e: string, depth = 0): string {
  if (!t) return e;
  let out: string;
  if (t.$ref) out = isEnumRef(c, t) ? `${e}->value` : `${e}->toArray()`;
  else if (t.type === "array") out = `array_map(static fn (mixed $v${depth}) => ${phpEncode(c, t.items, `$v${depth}`, depth + 1)}, ${e})`;
  else if (t.type === "string" && t.format === "date") out = `${e}->format('Y-m-d')`;
  else if (t.type === "string" && t.format === "date-time") out = `${e}->format(\\DATE_RFC3339_EXTENDED)`;
  else if (t.type === "number" && t.format === "decimal") out = `0 + ${e}`;
  else return e;
  return t.nullable ? `${e} === null ? null : ${out}` : out;
}
/** A query value as text (null stays null and is left out). */
function phpQuery(t: TypeRef, e: string): string {
  if (t.type === "boolean") return `${e} === null ? null : (${e} ? 'true' : 'false')`;
  if (t.type === "string" && t.format === "date") return `${e}?->format('Y-m-d')`;
  if (t.type === "string" && t.format === "date-time") return `${e}?->format(\\DATE_RFC3339_EXTENDED)`;
  return e;
}

export function laravelClientFiles(c: ServiceContract): Record<string, string> {
  const files: Record<string, string> = {};
  const svc = pascal(c.service);
  const cls = `${svc}Client`;
  const typesNs = `App\\Clients\\${svc}`;
  const php = (lines: string[]): string => stamp(lines.join("\n"), c, "//", "<?php ");
  for (const n of schemaNames(c)) {
    const s = c.schemas![n]!;
    const head = [``, `declare(strict_types=1);`, ``, `namespace ${typesNs};`, ``];
    const about = phpDocText(s.description ?? `"${n}" of the ${c.service} API (contract ${c.name} ${c.version}).`);
    if (s.enum) {
      files[`app/Clients/${svc}/${n}.php`] = php([...head, `/** ${about} */`, `enum ${n}: string`, `{`, ...s.enum.map((v) => `    case ${v} = '${v}';`), `}`, ``]);
      continue;
    }
    const req = new Set(s.required ?? []);
    const props = Object.entries(s.properties ?? {});
    const ordered = [...props.filter(([p]) => req.has(p)), ...props.filter(([p]) => !req.has(p))];
    const docParams = ordered.filter(([, t]) => needsDoc(t) || t.description).map(([p, t]) => ` * @param ${phpDocType(t)}${req.has(p) ? "" : "|null"} $${p}${t.description ? ` ${phpDocText(t.description)}` : ""}`);
    const ctor = ordered.map(([p, t]) => `        public ${req.has(p) ? phpType(t) : phpType({ ...t, nullable: true })} $${p}${req.has(p) ? "" : " = null"},`);
    const from = ordered.map(([p, t]) => {
      const plain = req.has(p) && !t.nullable;
      const e = plain ? `$data['${p}']` : `($data['${p}'] ?? null)`;
      const dec = phpDecode(c, plain ? t : { ...t, nullable: true }, e);
      return `            ${p}: ${dec === e && !plain ? `$data['${p}'] ?? null` : dec},`;
    });
    const toReq = ordered.filter(([p]) => req.has(p)).map(([p, t]) => `            '${p}' => ${phpEncode(c, t, `$this->${p}`)},`);
    const toOpt = ordered.filter(([p]) => !req.has(p)).flatMap(([p, t]) => [`        if ($this->${p} !== null) {`, `            $out['${p}'] = ${phpEncode(c, { ...t, nullable: false }, `$this->${p}`)};`, `        }`]);
    files[`app/Clients/${svc}/${n}.php`] = php([
      ...head,
      `/** ${about} */`,
      `final readonly class ${n}`,
      `{`,
      ...(docParams.length ? [`    /**`, ...docParams.map((l) => `    ${l}`), `     */`] : []),
      `    public function __construct(`,
      ...ctor,
      `    ) {`,
      `    }`,
      ``,
      `    /** @param array<string, mixed> $data the decoded JSON object */`,
      `    public static function fromArray(array $data): self`,
      `    {`,
      `        return new self(`,
      ...from,
      `        );`,
      `    }`,
      ``,
      `    /** @return array<string, mixed> the JSON object (optional properties without a value are left out) */`,
      `    public function toArray(): array`,
      `    {`,
      ...(toOpt.length ? [`        $out = [`, ...toReq, `        ];`, ...toOpt, `        return $out;`] : [`        return [`, ...toReq, `        ];`]),
      `    }`,
      `}`,
      ``,
    ]);
  }

  const used = new Set<string>();
  const collect = (t: TypeRef | undefined): void => { if (!t) return; if (t.$ref) used.add(refName(t.$ref)); collect(t.items); };
  const methods: string[] = [];
  for (const op of c.operations) {
    collect(op.request); collect(op.response);
    const parts = pathParts(op.path);
    const args: string[] = [];
    const docs: string[] = [];
    for (const part of parts) if (typeof part !== "string") args.push(`string|int ${phpVar(part.p)}`);
    const body = hasBody(op);
    if (body) { args.push(`${op.request !== undefined ? phpType(op.request) : "mixed"} $body`); if (needsDoc(op.request)) docs.push(`@param ${phpDocType(op.request)} $body`); }
    const q = Object.entries(op.query ?? {});
    for (const [k, t] of q) args.push(`${phpType({ ...t, nullable: true })} ${phpVar(k)} = null`);
    args.push(`array $headers = []`, `?string $bearer = null`);
    docs.push(`@param array<string, string> $headers e.g. ['Idempotency-Key' => $key]`);
    const ret = op.response ? phpType(op.response) : "mixed";
    if (needsDoc(op.response)) docs.push(`@return ${phpDocType(op.response)}`);
    const path = parts.length === 1 && typeof parts[0] === "string" ? `'${op.path}'` : parts.map((x) => (typeof x === "string" ? `'${x}'` : `rawurlencode((string) ${phpVar(x.p)})`)).join(" . ");
    const opts: string[] = [];
    if (q.length) opts.push(`'query' => array_filter([${q.map(([k, t]) => `'${k}' => ${phpQuery(t, `${phpVar(k)}`)}`).join(", ")}], static fn (mixed $v) => $v !== null)`);
    if (body) opts.push(`'json' => ${op.request !== undefined ? phpEncode(c, op.request, "$body") : "$body"}`);
    const call = `$this->call('${op.method.toUpperCase()}', ${path}, [${opts.join(", ")}], $headers, $bearer)`;
    methods.push(
      `    /**`,
      `     * ${phpDocText(op.description ?? `${op.method.toUpperCase()} ${op.path} (operation "${op.id}").`)}`,
      `     *`,
      ...docs.map((d) => `     * ${d}`),
      `     */`,
      `    public function ${methodName(op.id)}(${args.join(", ")}): ${ret}`,
      `    {`,
      ...(op.response ? [`        $data = ${call};`, `        return ${phpDecode(c, op.response, "$data")};`] : [`        return ${call};`]),
      `    }`,
      ``,
    );
  }
  const uses = [...[...used].sort().map((n) => `${typesNs}\\${n}`), "Pso\\Laravel\\ServiceClient"].sort().map((x) => `use ${x};`);
  files[`app/Clients/${cls}.php`] = php([
    ``, `declare(strict_types=1);`, ``, `namespace App\\Clients;`, ``, ...uses, ``,
    `/**`,
    ` * Typed client of the "${c.service}" service, generated by pso make:client from the contract "${c.name}" ${c.version}. Every call goes`,
    ` * through Pso\\Laravel\\ServiceClient: the service is found by name (PSO_UPSTREAM_${c.service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}, no URL here), TLS / mutual TLS, service`,
    ` * credentials, retries and the circuit breaker apply, correlation and trace travel with the call. A failed call is a`,
    ` * Pso\\Laravel\\UpstreamException whose $kind is a PSO problem kind (upstream_not_found, upstream_conflict, upstream_rejected, ...):`,
    ` * letting it propagate answers the matching problem. Resolved by the container: inject it, or app(${cls}::class).`,
    ` */`,
    `final class ${cls}`,
    `{`,
    `    public const SERVICE = '${c.service}';`,
    ``,
    `    public function __construct(private readonly ServiceClient $client)`,
    `    {`,
    `    }`,
    ``,
    ...methods,
    `    /**`,
    `     * @param array<string, mixed> $options`,
    `     * @param array<string, string> $headers`,
    `     * @return mixed the decoded JSON answer (null when the answer has no body)`,
    `     */`,
    `    private function call(string $method, string $path, array $options, array $headers, ?string $bearer): mixed`,
    `    {`,
    `        $response = $this->client->send(self::SERVICE, $method, $path, $options + ['headers' => $headers], $bearer);`,
    `        return $response->body() === '' ? null : $response->json();`,
    `    }`,
    `}`,
    ``,
  ]);
  return files;
}

// ---------------------------------------------------------------------------------------------------------------- Python (FastAPI, Django)

const PY_KEYWORDS = new Set("False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case type _".split(" "));
const pyId = (n: string, avoid: ReadonlySet<string> = new Set()): string => { const s = snake(n); return PY_KEYWORDS.has(s) || avoid.has(s) || s.startsWith("model_") ? `${s}_` : s; };
const pyModule = (service: string): string => pyId(service.replace(/-/g, "_"));
const pyDoc = (s: string): string => oneLine(s).replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"').replace(/"$/, '" ');
/** BaseModel attributes a field must not shadow, and the methods of the generated dataclasses. */
const PYDANTIC_ATTRS = new Set(["dict", "json", "copy", "schema", "schema_json", "construct", "validate", "parse_obj", "parse_raw", "parse_file", "from_orm", "update_forward_refs"]);
const DATACLASS_ATTRS = new Set(["from_json", "to_json"]);
const PY_PARAMS = new Set(["self", "body", "headers", "bearer", "r", "data"]);

function pyType(t: TypeRef | undefined, imp: Set<string>, decimalNumber: string): string {
  if (!t) { imp.add("typing.Any"); return "Any"; }
  let s: string;
  if (t.$ref) s = refName(t.$ref);
  else if (t.type === "array") s = `list[${pyType(t.items, imp, decimalNumber)}]`;
  else if (t.type === "boolean") s = "bool";
  else if (t.type === "integer") s = "int";
  else if (t.type === "number") { if (t.format === "decimal") { imp.add("decimal.Decimal"); s = decimalNumber; } else s = "float"; }
  else if (t.type === "string") {
    if (t.format === "uuid") { imp.add("uuid"); s = "uuid.UUID"; }
    else if (t.format === "date") { imp.add("datetime.date"); s = "date"; }
    else if (t.format === "date-time") { imp.add("datetime.datetime"); s = "datetime"; }
    else if (t.format === "decimal") { imp.add("decimal.Decimal"); s = "Decimal"; }
    else s = "str";
  } else { imp.add("typing.Any"); s = "Any"; }
  return t.nullable ? `${s} | None` : s;
}
const optionalPy = (s: string): string => (s.endsWith(" | None") || s === "Any" ? s : `${s} | None`);
function pyImports(imp: Set<string>, third: string[]): string[] {
  const std = new Map<string, Set<string>>();
  const plain: string[] = [];
  for (const i of imp) {
    const dot = i.lastIndexOf(".");
    if (dot < 0) { plain.push(i); continue; }
    const m = i.slice(0, dot);
    if (!std.has(m)) std.set(m, new Set());
    std.get(m)!.add(i.slice(dot + 1));
  }
  const lines = [...plain.map((p) => `import ${p}`), ...[...std.entries()].map(([m, n]) => `from ${m} import ${[...n].sort((a, b) => a.localeCompare(b, "en", { caseFirst: "upper" })).join(", ")}`)];
  // isort style: "import x" and "from x import y" sorted together by module name
  const key = (l: string): string => (l.startsWith("import ") ? "0" : "1") + l.replace(/^(import|from) /, "").split(" ")[0]!;
  return [`from __future__ import annotations`, ``, ...lines.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0)), ``, ...third];
}

/** The parts of a Python client both frameworks share: names of the arguments and the path expression of an operation. */
function pyOperation(op: ServiceContract["operations"][number]): { name: string; params: Array<{ py: string; raw: string }>; query: Array<{ py: string; raw: string; t: TypeRef }>; path: string } {
  const parts = pathParts(op.path);
  const params = parts.filter((x): x is { p: string } => typeof x !== "string").map((x) => ({ raw: x.p, py: pyId(x.p, PY_PARAMS) }));
  const taken = new Set(params.map((p) => p.py));
  const query = Object.entries(op.query ?? {}).map(([k, t]) => { let py = pyId(k, PY_PARAMS); while (taken.has(py)) py = `${py}_`; taken.add(py); return { raw: k, py, t }; });
  const path = params.length ? `f${JSON.stringify(parts.map((x) => (typeof x === "string" ? x.replace(/[{}]/g, (b) => b + b) : `{_segment(${params.find((p) => p.raw === x.p)!.py})}`)).join(""))}` : JSON.stringify(op.path);
  return { name: pyId(methodName(op.id), new Set(["close", "aclose"])), params, query, path };
}
const pyClientDoc = (c: ServiceContract, kind: string, base: string): string[] => [
  `"""Typed client of the "${c.service}" service, generated by pso make:client from the contract "${c.name}" ${c.version} (${kind}).`,
  ``,
  `Every call goes through ${base}: the service is found by name (PSO_UPSTREAM_${c.service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}, no URL here), TLS / mutual`,
  `TLS, service credentials, retries and the circuit breaker apply, correlation and trace travel with the call. A failed call raises`,
  `pso.http.UpstreamError whose \`\`kind\`\` is a PSO problem kind (upstream_not_found, upstream_conflict, upstream_rejected, ...): letting it`,
  `propagate answers the matching problem.`,
  `"""`,
];
const PY_TEXT_HELPERS = [
  `def _segment(value: object) -> str:`,
  `    return quote(_text(value), safe="")`,
  ``,
  ``,
  `def _text(value: object) -> str:`,
  `    if isinstance(value, bool):`,
  `        return "true" if value else "false"`,
  `    if isinstance(value, (date, datetime)):`,
  `        return value.isoformat()`,
  `    return str(value)`,
  ``,
  ``,
  `def _query(values: Mapping[str, object]) -> dict[str, str]:`,
  `    """The query parameters that have a value."""`,
  `    return {k: _text(v) for k, v in values.items() if v is not None}`,
];

export function fastapiClientFile(c: ServiceContract): string {
  const imp = new Set<string>(["functools", "typing.Any", "collections.abc.Mapping", "urllib.parse.quote", "datetime.date", "datetime.datetime"]);
  const pyd = new Set<string>(["TypeAdapter"]);
  const out: string[] = [];
  const names = schemaNames(c);
  const models: string[] = [];
  let decimalNumber = false;
  for (const n of names) {
    const s = c.schemas![n]!;
    out.push(``, ``);
    if (s.enum) {
      imp.add("enum.StrEnum");
      out.push(`class ${n}(StrEnum):`, `    """${pyDoc(s.description ?? `${n} of the ${c.service} API.`)}"""`, ``, ...s.enum.map((v) => `    ${PY_KEYWORDS.has(v) ? `${v}_` : v} = "${v}"`));
      continue;
    }
    models.push(n);
    pyd.add("BaseModel"); pyd.add("ConfigDict");
    const req = new Set(s.required ?? []);
    out.push(`class ${n}(BaseModel):`, `    """${pyDoc(s.description ?? `${n} of the ${c.service} API.`)}"""`, ``,
      `    model_config = ConfigDict(validate_by_name=True, validate_by_alias=True, serialize_by_alias=True, protected_namespaces=())`, ``);
    const props = Object.entries(s.properties ?? {});
    if (!props.length) out.push(`    pass`);
    for (const [p, t] of props) {
      const py = pyId(p, PYDANTIC_ATTRS);
      let type = pyType(t, imp, "DecimalNumber");
      const required = req.has(p);
      if (!required) type = optionalPy(type);
      const field: string[] = [];
      if (!required) field.push("default=None");
      if (py !== p) field.push(`alias=${JSON.stringify(p)}`);
      if (t.description) field.push(`description=${JSON.stringify(oneLine(t.description))}`);
      if (field.length === 1 && field[0] === "default=None") out.push(`    ${py}: ${type} = None`);
      else if (field.length) { pyd.add("Field"); out.push(`    ${py}: ${type} = Field(${field.join(", ")})`); }
      else out.push(`    ${py}: ${type}`);
    }
  }
  const methods: string[] = [];
  for (const op of c.operations) {
    const o = pyOperation(op);
    const args = ["self", ...o.params.map((p) => `${p.py}: str | int`)];
    const body = hasBody(op);
    const reqType = op.request !== undefined ? pyType(op.request, imp, "DecimalNumber") : "Any";
    if (body) args.push(`body: ${reqType}`);
    args.push("*", ...o.query.map((q) => `${q.py}: ${optionalPy(pyType(q.t, imp, "DecimalNumber"))} = None`), "headers: Mapping[str, str] | None = None", "bearer: str | None = None");
    const ret = pyType(op.response, imp, "DecimalNumber");
    const kw = [
      ...(o.query.length ? [`params=_query({${o.query.map((q) => `${JSON.stringify(q.raw)}: ${q.py}`).join(", ")}})`] : []),
      ...(body ? [`json=${op.request !== undefined ? `_dump(${reqType}, body)` : "body"}`] : []),
      "headers=headers", "bearer=bearer",
    ];
    methods.push(``,
      `    async def ${o.name}(${args.join(", ")}) -> ${ret}:`,
      `        """${pyDoc(op.description ?? `${op.method.toUpperCase()} ${op.path} (operation "${op.id}").`)}"""`,
      `        r = await self._client.request(SERVICE, "${op.method.toUpperCase()}", ${o.path}, ${kw.join(", ")})`,
      `        return _load(${ret}, r.content)`,
    );
  }
  decimalNumber = /\bDecimalNumber\b/.test([...out, ...methods].join("\n"));
  if (decimalNumber) { imp.add("typing.Annotated"); imp.add("decimal.Decimal"); pyd.add("PlainSerializer"); }
  const third = [`from pso.http import ServiceClient`, `from pydantic import ${[...pyd].sort().join(", ")}`].sort((a, b) => a.split(" ")[1]!.localeCompare(b.split(" ")[1]!));
  const text = [
    ...pyClientDoc(c, "FastAPI: Pydantic v2 models, async", "pso.http.ServiceClient (``pso.client`` of the application)"),
    ``,
    ...pyImports(imp, third),
    ``,
    `SERVICE = "${c.service}"`,
    ...(decimalNumber ? [``, `# a "number" with format "decimal": exact in Python, a JSON number on the wire`, `DecimalNumber = Annotated[Decimal, PlainSerializer(float, return_type=float, when_used="json")]`] : []),
    ...out,
    ``, ``,
    `class ${pascal(c.service)}Client:`,
    `    """Use one per application: \`\`${pascal(c.service)}Client(pso.client)\`\` (in a router: \`\`Depends(lambda: ${pascal(c.service)}Client(pso.client))\`\`)."""`,
    ``,
    `    def __init__(self, client: ServiceClient) -> None:`,
    `        self._client = client`,
    ...methods,
    ``, ``,
    `@functools.cache`,
    `def _adapter(tp: Any) -> TypeAdapter[Any]:`,
    `    return TypeAdapter(tp)`,
    ``, ``,
    `def _load(tp: Any, content: bytes) -> Any:`,
    `    """The answer validated against its contract type (None when it has no body)."""`,
    `    return _adapter(tp).validate_json(content) if content else None`,
    ``, ``,
    `def _dump(tp: Any, value: Any) -> Any:`,
    `    """A request body as JSON values (by the contract's names; optional fields that were not set are left out)."""`,
    `    return _adapter(tp).dump_python(value, mode="json", by_alias=True, exclude_unset=True)`,
    ``, ``,
    ...PY_TEXT_HELPERS,
    ...(models.length ? [``, ``, `for _model in (${models.join(", ")}${models.length === 1 ? "," : ""}):`, `    _model.model_rebuild()`] : []),
    ``,
  ];
  return stamp(text.join("\n"), c, "#");
}

function pyDecode(c: ServiceContract, t: TypeRef | undefined, e: string, depth = 0): string {
  if (!t) return e;
  let out: string;
  if (t.$ref) out = isEnumRef(c, t) ? `${refName(t.$ref)}(${e})` : `${refName(t.$ref)}.from_json(${e})`;
  else if (t.type === "array") out = `[${pyDecode(c, t.items, `v${depth}`, depth + 1)} for v${depth} in ${e}]`;
  else if (t.type === "string" && t.format === "uuid") out = `uuid.UUID(${e})`;
  else if (t.type === "string" && t.format === "date") out = `date.fromisoformat(${e})`;
  else if (t.type === "string" && t.format === "date-time") out = `datetime.fromisoformat(${e})`;
  else if (t.format === "decimal") out = `Decimal(${e})`;
  else if (t.type === "number") out = `float(${e})`;
  else return e;
  return t.nullable ? `None if ${e} is None else ${out}` : out;
}
function pyEncode(c: ServiceContract, t: TypeRef | undefined, e: string, depth = 0): string {
  if (!t) return e;
  let out: string;
  if (t.$ref) out = isEnumRef(c, t) ? `${e}.value` : `${e}.to_json()`;
  else if (t.type === "array") out = `[${pyEncode(c, t.items, `v${depth}`, depth + 1)} for v${depth} in ${e}]`;
  else if (t.type === "string" && t.format === "uuid") out = `str(${e})`;
  else if (t.type === "string" && (t.format === "date" || t.format === "date-time")) out = `${e}.isoformat()`;
  else if (t.type === "string" && t.format === "decimal") out = `str(${e})`;
  else if (t.type === "number" && t.format === "decimal") out = `float(${e})`;
  else return e;
  return t.nullable ? `None if ${e} is None else ${out}` : out;
}

export function djangoClientFile(c: ServiceContract): string {
  const imp = new Set<string>(["functools", "json", "decimal.Decimal", "typing.Any", "collections.abc.Mapping", "urllib.parse.quote", "datetime.date", "datetime.datetime"]);
  const out: string[] = [];
  for (const n of schemaNames(c)) {
    const s = c.schemas![n]!;
    out.push(``, ``);
    if (s.enum) {
      imp.add("enum.StrEnum");
      out.push(`class ${n}(StrEnum):`, `    """${pyDoc(s.description ?? `${n} of the ${c.service} API.`)}"""`, ``, ...s.enum.map((v) => `    ${PY_KEYWORDS.has(v) ? `${v}_` : v} = "${v}"`));
      continue;
    }
    imp.add("dataclasses.dataclass");
    const req = new Set(s.required ?? []);
    const props = Object.entries(s.properties ?? {}).map(([p, t]) => ({ p, t, py: pyId(p, DATACLASS_ATTRS), required: req.has(p) }));
    out.push(`@dataclass(frozen=True, kw_only=True, slots=True)`, `class ${n}:`, `    """${pyDoc(s.description ?? `${n} of the ${c.service} API.`)}"""`, ``);
    for (const x of props) {
      const type = pyType(x.t, imp, "Decimal");
      out.push(`    ${x.py}: ${x.required ? type : optionalPy(type)}${x.required ? "" : " = None"}${x.t.description ? `  # ${oneLine(x.t.description)}` : ""}`);
    }
    if (props.length) out.push(``);
    out.push(
      `    @classmethod`,
      `    def from_json(cls, data: Mapping[str, Any]) -> ${n}:`,
      `        """From the decoded JSON object (numbers decoded as Decimal, see _json)."""`,
      ...(props.length ? [`        return cls(`, ...props.map((x) => {
        const plain = x.required && !x.t.nullable;
        return `            ${x.py}=${pyDecode(c, plain ? x.t : { ...x.t, nullable: true }, plain ? `data[${JSON.stringify(x.p)}]` : `data.get(${JSON.stringify(x.p)})`)},`;
      }), `        )`] : [`        return cls()`]),
      ``,
      `    def to_json(self) -> dict[str, Any]:`,
      `        """The JSON object (optional fields without a value are left out)."""`,
      ...(props.some((x) => !x.required) ? [
        `        out: dict[str, Any] = {${props.filter((x) => x.required).map((x) => `${JSON.stringify(x.p)}: ${pyEncode(c, x.t, `self.${x.py}`)}`).join(", ")}}`,
        ...props.filter((x) => !x.required).flatMap((x) => [`        if self.${x.py} is not None:`, `            out[${JSON.stringify(x.p)}] = ${pyEncode(c, { ...x.t, nullable: false }, `self.${x.py}`)}`]),
        `        return out`,
      ] : [`        return {${props.map((x) => `${JSON.stringify(x.p)}: ${pyEncode(c, x.t, `self.${x.py}`)}`).join(", ")}}`]),
    );
  }
  const methods: string[] = [];
  for (const op of c.operations) {
    const o = pyOperation(op);
    const args = ["self", ...o.params.map((p) => `${p.py}: str | int`)];
    const body = hasBody(op);
    if (body) args.push(`body: ${op.request !== undefined ? pyType(op.request, imp, "Decimal") : "Any"}`);
    args.push("*", ...o.query.map((q) => `${q.py}: ${optionalPy(pyType(q.t, imp, "Decimal"))} = None`), "headers: Mapping[str, str] | None = None", "bearer: str | None = None");
    const ret = pyType(op.response, imp, "Decimal");
    const kw = [
      ...(o.query.length ? [`params=_query({${o.query.map((q) => `${JSON.stringify(q.raw)}: ${q.py}`).join(", ")}})`] : []),
      ...(body ? [`json=${op.request !== undefined ? pyEncode(c, op.request, "body") : "body"}`] : []),
      "headers=headers", "bearer=bearer",
    ];
    methods.push(``,
      `    def ${o.name}(${args.join(", ")}) -> ${ret}:`,
      `        """${pyDoc(op.description ?? `${op.method.toUpperCase()} ${op.path} (operation "${op.id}").`)}"""`,
      `        r = self._client.request(SERVICE, "${op.method.toUpperCase()}", ${o.path}, ${kw.join(", ")})`,
      ...(op.response ? [`        data = _json(r.content)`, `        return ${pyDecode(c, op.response, "data")}`] : [`        return r.json() if r.content else None`]),
    );
  }
  const cls = `${pascal(c.service)}Client`;
  const text = [
    ...pyClientDoc(c, "Django: dataclasses, synchronous", "pso.http.SyncServiceClient"),
    ``,
    ...pyImports(imp, [`from pso.http import SyncServiceClient`]),
    ``,
    `SERVICE = "${c.service}"`,
    ...out,
    ``, ``,
    `class ${cls}:`,
    `    """\`\`${cls}()\`\` uses the process-wide service client of this service (pso_django settings); pass another one to replace it."""`,
    ``,
    `    def __init__(self, client: SyncServiceClient | None = None) -> None:`,
    `        self._client = client if client is not None else _default_client()`,
    ...methods,
    ``, ``,
    `@functools.cache`,
    `def _default_client() -> SyncServiceClient:`,
    `    from pso_django.apps import service`,
    ``,
    `    return SyncServiceClient(service().settings)`,
    ``, ``,
    `def _json(content: bytes) -> Any:`,
    `    """The decoded answer, numbers as Decimal (exact); None when it has no body."""`,
    `    return json.loads(content, parse_float=Decimal) if content else None`,
    ``, ``,
    ...PY_TEXT_HELPERS,
    ``,
  ];
  return stamp(text.join("\n"), c, "#");
}

// ---------------------------------------------------------------------------------------------------------------- Rust

const RS_KEYWORDS = new Set("as async await break const continue crate dyn else enum extern false fn for gen if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while abstract become box do final macro override priv try typeof unsized virtual yield".split(" "));
/** A Rust identifier (snake_case) for a contract name: keywords get a trailing underscore, a leading digit an underscore before it. */
const rsId = (n: string, taken: ReadonlySet<string> = new Set()): string => {
  let id = snake(n).replace(/^_+|_+$/g, "") || "value";
  if (/^[0-9]/.test(id)) id = `_${id}`;
  if (RS_KEYWORDS.has(id) || taken.has(id)) id = `${id}_`;
  return id;
};
/** What `#[derive(Json)]` calls a field by default: its identifier in camelCase. */
const rsCamel = (id: string): string => id.replace(/_+$/, "").replace(/_([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
const rsDoc = (text: string, indent: string): string => `${indent}/// ${oneLine(text)}`;
const rsStr = (s: string): string => JSON.stringify(s);
/** The module of a service's client: src/clients/<module>.rs. */
export const rsModule = (service: string): string => rsId(service);

function rsType(t: TypeRef | undefined, use: Set<string>, self?: string): string {
  let s: string;
  if (!t) { use.add("json::Value"); s = "Value"; }
  else if (t.$ref) { s = refName(t.$ref); if (s === self) s = `Box<${s}>`; }
  else if (t.type === "array") s = `Vec<${rsType(t.items, use)}>`;
  else if (t.type === "boolean") s = "bool";
  else if (t.type === "integer") s = "i64";
  else if (t.type === "number") { if (t.format === "decimal") { use.add("Decimal"); s = "Decimal"; } else s = "f64"; }
  else if (t.type === "string") {
    if (t.format === "uuid") { use.add("Uuid"); s = "Uuid"; }
    else if (t.format === "date-time") { use.add("Timestamp"); s = "Timestamp"; }
    else if (t.format === "decimal") { use.add("Decimal"); s = "Decimal"; }
    else s = "String";
  } else { use.add("json::Value"); s = "Value"; }
  return t?.nullable ? `Option<${s}>` : s;
}
/** A query parameter's type: a scalar keeps its type (written with its text form), anything else is passed as text. */
function rsQueryType(t: TypeRef, use: Set<string>): string {
  const scalar = !t.$ref && ["boolean", "integer", "number", "string"].includes(t.type ?? "");
  return scalar ? rsType({ ...t, nullable: false }, use) : "String";
}

/** The files of a Rust client: src/clients/<module>.rs (generated), and src/clients/mod.rs and src/lib.rs declaring it. */
export function rustClientPlan(c: ServiceContract, projectDir: string): NativeClientPlan {
  const mod = rsModule(c.service);
  const rel = `src/clients/${mod}.rs`;
  const notes: string[] = [];
  const updates: Record<string, string> = {};
  const modRel = "src/clients/mod.rs";
  const modAbs = join(projectDir, "src", "clients", "mod.rs");
  const line = `pub mod ${mod};`;
  if (!existsSync(modAbs)) updates[modRel] = `//! Typed clients of the services this one calls, one file each: \`pso make:client <service>\` writes them (regenerate, do not edit).\n\n${line}\n`;
  else {
    const text = readFileSync(modAbs, "utf8");
    if (!new RegExp(`^\\s*pub mod ${mod};`, "m").test(text)) updates[modRel] = `${text}${text.endsWith("\n") ? "" : "\n"}${line}\n`;
  }
  const libAbs = join(projectDir, "src", "lib.rs");
  if (existsSync(libAbs)) {
    const text = readFileSync(libAbs, "utf8");
    if (!/^\s*pub mod clients;/m.test(text)) {
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const m = /^pub mod app;[^\n]*$/m.exec(text);
      if (m) { const at = m.index + m[0].replace(/\r$/, "").length; updates["src/lib.rs"] = text.slice(0, at) + eol + "pub mod clients;" + text.slice(at); }
      else notes.push("src/lib.rs has no `pub mod app;` line: declare the clients yourself: pub mod clients;");
    }
  } else notes.push("src/lib.rs not found: declare the clients yourself: pub mod clients;");
  const cls = `${pascal(c.service)}Client`;
  notes.push(`keep one in the state: ${cls}::new(context.services.clone()) (in src/app/state.rs), then state.${mod}.<method>(Caller::request(&req), ...)`);
  return { files: { [rel]: rustClientFile(c) }, updates, notes };
}

export function rustClientFile(c: ServiceContract): string {
  const use = new Set<string>();
  const out: string[] = [];
  const names = schemaNames(c);
  const taken = new Set(names);
  for (const n of names) {
    const s = c.schemas![n]!;
    out.push(``, rsDoc(s.description ?? `${n} of the ${c.service} API.`, ""));
    if (s.enum) {
      const variants = new Set<string>();
      out.push(`#[derive(Clone, Copy, Debug, PartialEq, Eq, Json)]`, `pub enum ${n} {`);
      for (const v of s.enum) {
        let id = pascal(v.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase()) || "Value";
        if (/^[0-9]/.test(id)) id = `V${id}`;
        while (variants.has(id)) id = `${id}_`;
        variants.add(id);
        out.push(`    /// \`${v.replace(/`/g, "'")}\``, `    #[json(rename = ${rsStr(v)})]`, `    ${id},`);
      }
      out.push(`}`);
      continue;
    }
    const req = new Set(s.required ?? []);
    const props = Object.entries(s.properties ?? {});
    const eq = !/\b(f64|Value)\b/.test(props.map(([, t]) => rsType(t, new Set(), n)).join(" "));
    out.push(`#[derive(Clone, Debug, PartialEq${eq ? ", Eq" : ""}, Json)]`, `#[json(allow_unknown)]`, `pub struct ${n} {`);
    const fields = new Set<string>();
    for (const [p, t] of props) {
      const id = rsId(p, fields);
      fields.add(id);
      let type = rsType(t, use, n);
      const required = req.has(p);
      if (!required && !type.startsWith("Option<")) type = `Option<${type}>`;
      out.push(rsDoc(t.description ?? (required ? `\`${p}\`.` : `\`${p}\` (optional).`), "    "));
      const opts = [...(rsCamel(id) !== p || RS_KEYWORDS.has(id.replace(/_$/, "")) ? [`rename = ${rsStr(p)}`] : []), ...(!required ? ["omit_null"] : [])];
      if (opts.length) out.push(`    #[json(${opts.join(", ")})]`);
      out.push(`    pub ${id}: ${type},`);
    }
    out.push(`}`);
  }
  const methods: string[] = [];
  const queries: string[] = [];
  let anyPath = false;
  for (const op of c.operations) {
    const name = rsId(methodName(op.id), new Set(["new"]));
    const parts = pathParts(op.path);
    const params = parts.filter((x): x is { p: string } => typeof x !== "string").map((x) => ({ raw: x.p, rs: rsId(x.p, new Set(["caller", "body", "query", "path", "call"])) }));
    const args = ["&self", "caller: Caller<'_>", ...params.map((p) => `${p.rs}: &impl std::fmt::Display`)];
    const body = hasBody(op);
    if (body) {
      const type = op.request !== undefined ? rsType(op.request, use) : (use.add("json::Value"), "Value");
      // a nullable body is taken as Option<&T> (clippy: a reference to an Option is not idiomatic)
      args.push(type.startsWith("Option<") ? `body: Option<&${type.slice(7, -1)}>` : `body: &${type}`);
    }
    const fields: Array<{ k: string; id: string; t: TypeRef; type: string }> = [];
    for (const [k, t] of Object.entries(op.query ?? {})) fields.push({ k, id: rsId(k, new Set(fields.map((x) => x.id))), t, type: rsQueryType(t, use) });
    if (fields.length) {
      let qStruct = `${pascal(methodName(op.id))}Query`;
      while (taken.has(qStruct)) qStruct = `${qStruct}Params`;
      taken.add(qStruct);
      queries.push(``, `/// The query parameters of \`${name}\` (a parameter left at \`None\` is not sent).`, `#[derive(Clone, Debug, Default, PartialEq)]`, `pub struct ${qStruct} {`,
        ...fields.flatMap((x) => [rsDoc(x.t.description ?? `\`${x.k}\`.`, "    "), `    pub ${x.id}: Option<${x.type}>,`]), `}`);
      args.push(`query: &${qStruct}`);
    }
    const ret = op.response !== undefined ? rsType(op.response, use) : (use.add("json::Value"), "Value");
    const lines: string[] = [];
    let pathExpr = rsStr(op.path);
    if (params.length) {
      anyPath = true;
      const fmt = parts.map((x) => (typeof x === "string" ? x.replace(/[{}]/g, (b) => b + b) : "{}")).join("");
      lines.push(`        let path = format!(${rsStr(fmt)}, ${parts.filter((x): x is { p: string } => typeof x !== "string").map((x) => `path_segment(${params.find((p) => p.raw === x.p)!.rs})`).join(", ")});`);
      pathExpr = "&path";
    }
    const bodyArg = !body ? "" : args.some((a) => a.startsWith("body: Option<")) ? ".json(&body)" : ".json(body)";
    lines.push(`        let ${fields.length ? "mut " : ""}call = self.client.request(SERVICE, ${rsStr(op.method.toUpperCase())}, ${pathExpr}).with(caller)${bodyArg};`);
    for (const f of fields) lines.push(`        if let Some(value) = &query.${f.id} {`, `            call = call.query(${rsStr(f.k)}, ${f.type === "String" ? "value" : "&value.to_string()"});`, `        }`);
    // an operation without a response type gives the answer as a JSON value (Null for no body), as the other runtimes do
    lines.push(op.response !== undefined ? `        call.send().await?.json()` : `        call.send().await?.value()`);
    const signature = `    pub async fn ${name}(${args.join(", ")}) -> Result<${ret}, UpstreamError> {`;
    methods.push(
      ``,
      rsDoc(op.description ?? `${op.method.toUpperCase()} ${op.path} (operation "${op.id}").`, "    "),
      `    ///`,
      `    /// # Errors`,
      `    /// [\`UpstreamError\`]: the call failed, or the service answered with an error (its kind is the problem a handler answers with`,
      `    /// \`?\`)${op.response === undefined ? ", or the answer is not JSON" : `, or the answer does not read as \`${ret}\``}.`,
      ...(args.length > 7 ? [`    #[allow(clippy::too_many_arguments)]`] : []),
      // rustfmt's layout: one line when it fits in 140 columns, else one argument per line
      ...(signature.length <= 140 ? [signature] : [`    pub async fn ${name}(`, ...args.map((a) => `        ${a},`), `    ) -> Result<${ret}, UpstreamError> {`]),
      ...lines,
      `    }`,
    );
  }
  const top = ["Decimal", "Json", "Timestamp", "Uuid"].filter((x) => (x === "Json" ? names.length > 0 : use.has(x)));
  const imports = [
    `use pso::client::{Caller, ServiceClient, UpstreamError${anyPath ? ", path_segment" : ""}};`,
    ...(use.has("json::Value") ? [`use pso::json::Value;`] : []),
    ...(top.length ? [top.length === 1 ? `use pso::${top[0]};` : `use pso::{${top.join(", ")}};`] : []),
  ];
  const upstream = `PSO_UPSTREAM_${c.service.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const text = [
    `//! Typed client of the "${c.service}" service, generated by \`pso make:client\` from the contract "${c.name}" ${c.version}.`,
    `//!`,
    `//! Every call goes through the service client (\`pso::ServiceClient\`): the service is found by name (\`${upstream}\`, no URL`,
    `//! here), TLS, mutual TLS, service credentials, retries and the circuit breaker apply, and the correlation id and trace of the`,
    `//! [\`Caller\`] travel with the call. A failed call is an [\`UpstreamError\`] whose kind is a PSO problem (\`upstream_not_found\`,`,
    `//! \`upstream_conflict\`, ...): \`?\` in a handler answers the matching problem.`,
    `#![allow(clippy::doc_markdown)] // the descriptions come from the contract`,
    ``,
    ...imports,
    ``,
    `/// The service's name (\`${upstream}\` declares where it is).`,
    `pub const SERVICE: &str = ${rsStr(c.service)};`,
    ...out,
    ...queries,
    ``,
    `/// The client of "${c.service}": keep one in the state, built from \`context.services\`.`,
    `#[derive(Clone, Debug)]`,
    `pub struct ${pascal(c.service)}Client {`,
    `    client: ServiceClient,`,
    `}`,
    ``,
    `impl ${pascal(c.service)}Client {`,
    `    /// The client, on the service's \`ServiceClient\`.`,
    `    pub fn new(client: ServiceClient) -> Self {`,
    `        Self { client }`,
    `    }`,
    ...methods,
    `}`,
    ``,
  ];
  return stamp(text.join("\n"), c, "//");
}

export const isNativeClientRuntime = (r: string): r is NativeClientRuntime => (NATIVE_CLIENT_RUNTIMES as readonly string[]).includes(r);
