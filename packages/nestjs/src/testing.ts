/**
 * @pso/nestjs/testing: the real service in a test (configuration, guard, body rules, problems, routes), on a random local port, with the
 * providers the test replaces. There is no database behind it: a repository the test does not replace fails when it is used.
 */
import { request as httpRequest } from "node:http";
import { Test } from "@nestjs/testing";
import type { InjectionToken, Type } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { getDataSourceToken } from "@nestjs/typeorm";
import { createService, type PsoNestService, type ServiceOptions } from "./service.ts";

export interface TestServiceOptions extends ServiceOptions {
  /** what replaces each provider: `[[ProductRepository, new InMemoryProducts()]]` */
  replace?: ReadonlyArray<readonly [InjectionToken | Type<unknown>, unknown]>;
}
/** What the service answered. */
export interface TestResponse {
  status: number;
  headers: { get(name: string): string | null; has(name: string): boolean };
  text(): Promise<string>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as in fetch: the test knows the shape it asserts
  json(): Promise<any>;
}
export interface TestService { url: string; service: PsoNestService; request(method: string, path: string, o?: { token?: string; body?: unknown; headers?: Record<string, string> }): Promise<TestResponse>; close(): Promise<void> }

/** One request on a connection of its own, with the path exactly as given. (fetch would normalise the path.) */
const send = (url: string, method: string, path: string, headers: Record<string, string>, body: string | undefined): Promise<TestResponse> => new Promise((ok, no) => {
  const { hostname, port } = new URL(url);
  const req = httpRequest({ hostname, port, method, path, agent: false, headers: { ...headers, ...(body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) }) } }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c: Buffer) => chunks.push(c)).on("error", no).on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const get = (name: string): string | null => { const v = res.headers[name.toLowerCase()]; return v === undefined ? null : Array.isArray(v) ? v.join(", ") : v; };
      ok({ status: res.statusCode ?? 500, headers: { get, has: (name) => get(name) !== null }, text: async () => text, json: async () => JSON.parse(text) as unknown });
    });
  });
  req.on("error", no);
  req.end(body);
});

/** `node --test --test-force-exit` ends the process as soon as the last test ends. On Windows, Node 24 aborts (src\win\async.c) when that
 *  happens while V8 still works in the background on the code it has just loaded; a short pause after the service closes is enough. */
const SETTLE_MS = 300;

const noDatabase = (): Error => new Error("this test service has no database: replace the repository (createTestService({ replace: [[ProductRepository, fake]] }))");

export async function createTestService(o: TestServiceOptions): Promise<TestService> {
  const repository = new Proxy({}, { get: (_t, k) => (typeof k === "symbol" || /^(then|on[A-Z]|before[A-Z])/.test(k) ? undefined : () => { throw noDatabase(); }) });
  const source = { options: { type: "postgres" }, entityMetadatas: [], isInitialized: false, getRepository: () => repository, getTreeRepository: () => repository, manager: repository };
  const service = await createService({ ...o, env: { PSO_ENV: "test", PSO_SERVICE_NAME: "test-service", PORT: "0", HOST: "127.0.0.1", PSO_LOG_LEVEL: "silent", PSO_RATE_LIMIT_ENABLED: "false", ...(o.env ?? {}) } }, {
    database: false,
    async create(root, adapter, options) {
      let b = Test.createTestingModule({ imports: [root] }).overrideProvider(getDataSourceToken()).useValue(source);
      for (const [token, value] of o.replace ?? []) b = b.overrideProvider(token).useValue(value);
      return (await b.compile()).createNestApplication<NestExpressApplication>(adapter, options);
    },
  });
  const url = await service.listen();
  return {
    url, service, close: async () => { await service.close(); if (process.platform === "win32") await new Promise((ok) => setTimeout(ok, SETTLE_MS)); },
    request: (method, path, r = {}) => send(url, method, path, { ...(r.body !== undefined ? { "content-type": "application/json" } : {}), ...(r.token ? { authorization: `Bearer ${r.token}` } : {}), ...(r.headers ?? {}) },
      r.body === undefined ? undefined : typeof r.body === "string" ? r.body : JSON.stringify(r.body)),
  };
}
