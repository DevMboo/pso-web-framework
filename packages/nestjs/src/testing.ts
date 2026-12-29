/**
 * @pso/nestjs/testing: the real orchestrator in a test (declarations, guard, DTO rules, problems), on a random local port, with the
 * providers the test replaces. Calls to services go nowhere unless the test replaces the provider or the UpstreamClient.
 */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import type { DynamicModule, InjectionToken, Type } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { createOrchestrator, type OrchestratorOptions, type PsoNestOrchestrator } from "./orchestrator.ts";

export interface TestOrchestratorOptions extends Partial<OrchestratorOptions> {
  /** what replaces each provider: `[[UpstreamClient, fakeUpstreams()], [ProductsProvider, { list: async () => [] }]]` */
  replace?: ReadonlyArray<readonly [InjectionToken | Type<unknown>, unknown]>;
}
/** What the orchestrator answered. */
export interface TestResponse {
  status: number;
  headers: Headers;
  text(): Promise<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as in fetch: the test knows the shape it asserts
  json(): Promise<any>;
}
export interface TestOrchestrator { url: string; orchestrator: PsoNestOrchestrator; request(method: string, path: string, o?: { token?: string; body?: unknown; headers?: Record<string, string> }): Promise<TestResponse>; close(): Promise<void> }

/** One request on a connection of its own, with the path exactly as given. (fetch would normalise the path.) */
const send = (url: string, method: string, path: string, headers: Record<string, string>, body: string | undefined): Promise<TestResponse> => new Promise((ok, no) => {
  const { hostname, port } = new URL(url);
  const req = httpRequest({ hostname, port, method, path, agent: false, headers: { ...headers, ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }) } }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c)).on("error", no).on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      ok({ status: res.statusCode ?? 500, headers: new Headers(Object.entries(res.headers).map(([k, v]) => [k, String(v)] as [string, string])), text: async () => text, json: async () => JSON.parse(text) as unknown });
    });
  });
  req.on("error", no);
  req.end(body);
});

/** `node --test --test-force-exit` ends the process as soon as the last test ends. On Windows, Node 24 aborts (src\win\async.c) when that
 *  happens while V8 still works in the background on the code it has just loaded; a short pause after closing is enough. */
const SETTLE_MS = 300;

const compiled = new Map<string, string>();
/**
 * The project as it is now, compiled with its own TypeScript: a test never runs an old build. Once per process, in a folder of its own that
 * is removed when the process ends: `node --test` runs the test files at the same time, and one must not read what another is writing.
 */
function compile(projectDir: string): string {
  const known = compiled.get(projectDir), out = join(projectDir, ".test-dist", `app-${process.pid}`);
  if (known) return known;
  process.once("exit", () => { try { rmSync(out, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a leftover in an ignored folder */ } });
  const r = spawnSync(process.execPath, [createRequire(join(projectDir, "package.json")).resolve("typescript/bin/tsc"), "-p", projectDir, "--outDir", out, "--sourceMap", "false"], { encoding: "utf8", windowsHide: true, env: { ...process.env, NODE_OPTIONS: "" } });
  if (r.status !== 0) throw new Error(`the orchestrator does not compile:\n${(r.stdout || r.stderr).slice(0, 4000)}`);
  compiled.set(projectDir, out);
  return out;
}

/** Without `appDir`, the project in `projectDir` (default: the current directory) is compiled first. */
export async function createTestOrchestrator(o: TestOrchestratorOptions = {}): Promise<TestOrchestrator> {
  const projectDir = o.projectDir ?? (o.appDir ? undefined : resolve(process.cwd())), appDir = o.appDir ?? compile(projectDir!);
  const { PORT: _port, HOST: _host, ...env } = { PSO_ENV: "test", PSO_LOG_LEVEL: "silent", ...(o.env ?? process.env) } as NodeJS.ProcessEnv;
  const orchestrator = await createOrchestrator({ port: 0, host: "127.0.0.1", ...o, env, appDir, ...(projectDir ? { projectDir } : {}) }, async (root, adapter, options) => {
    let b = Test.createTestingModule({ imports: [root] });
    // a test imports a provider from src/, the orchestrator runs the compiled one: a class is recognised by its name
    const own = new Map<string, InjectionToken>((root.imports ?? []).flatMap((m) => ((m as DynamicModule).providers ?? []) as Array<Type<unknown>>).map((p) => [p.name, p]));
    for (const [token, value] of o.replace ?? []) b = b.overrideProvider((typeof token === "function" ? own.get(token.name) : undefined) ?? token).useValue(value);
    return (await b.compile()).createNestApplication<NestExpressApplication>(adapter, options);
  });
  const url = await orchestrator.listen();
  return {
    url, orchestrator, close: async () => { await orchestrator.close(); if (process.platform === "win32") await new Promise((ok) => setTimeout(ok, SETTLE_MS)); },
    request: (method, path, r = {}) => send(url, method, path, { ...(r.body !== undefined ? { "content-type": "application/json" } : {}), ...(r.token ? { authorization: `Bearer ${r.token}` } : {}), ...(r.headers ?? {}) },
      r.body === undefined ? undefined : typeof r.body === "string" ? r.body : JSON.stringify(r.body)),
  };
}
