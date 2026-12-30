import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, Server } from "node:http";
import { join } from "node:path";
import { evaluate, type Principal, type SecurityRuntime } from "@pso/security";
import { log, traceparentOf, type FieldValidator, type Guard, type OtelRuntime, type OwnedResources, type Readiness, type Telemetry } from "@pso/http";
import { currentOrchestratorRequest } from "./context.ts";
import { refuse } from "./start-error.ts";

/**
 * PSO Channels (real-time delivery to browsers) and PSO Dispatch (events through a broker) in this orchestrator. Everything they do is in
 * `@pso/channels` and `@pso/dispatch`, the packages of the PSO orchestrator; this file connects them to the server, the identity, the
 * dependencies and the shutdown. Each package is loaded only when the project uses it.
 */
export type Class = new (...args: never[]) => unknown;
type Issue = { code: string; message: string };
interface Health { status: string; detail?: string }
interface DispatchPackage { Dispatch: Class; prepareDispatch(o: object): Promise<PreparedDispatch>; currentDispatchTrace?: () => { traceparent?: string } | undefined }
interface PreparedDispatch { dispatch: { health?(): Promise<Health>; metrics?(): unknown }; runtime?: { useTracer?(t: object): void }; start(resolve: (c: Class) => unknown): Promise<void>; stop(): Promise<void>; backlog?: () => unknown }
interface ChannelsPackage {
  ChannelRegistry: new () => { add(module: string, classes: readonly Class[]): string[] };
  ChannelPublisher: Class;
  loadChannelsConfig(projectDir: string, env: NodeJS.ProcessEnv): { enabled: boolean; path: string };
  attachChannels(o: object): Promise<{ hub: { metrics(): unknown }; health?: () => Promise<Health>; close(): Promise<void> }>;
}

export interface MessagingOptions {
  appDir: string; projectDir: string; service: string; environment: string;
  env: NodeJS.ProcessEnv;
  /** `env` with the values of pso.config.json */
  effective: NodeJS.ProcessEnv;
  modules: ReadonlyArray<{ model: { dir: string }; def?: { channels?: readonly unknown[]; providers?: readonly unknown[]; controllers?: readonly unknown[] } | undefined }>;
  owned: OwnedResources;
  telemetry: Telemetry;
}
export interface MessagingStart {
  server: Server;
  /** the instance of a class, with its dependencies */
  instance(c: Class): unknown;
  guard: Guard | undefined;
  security: SecurityRuntime | undefined;
  readiness: Readiness;
  /** the dependencies that do not take this instance out of rotation (PSO_READINESS_OPTIONAL) */
  optional: ReadonlySet<string>;
  otel: OtelRuntime | undefined;
  traces: boolean;
}
export interface Messaging {
  /** what the application may inject: Dispatch and ChannelPublisher */
  readonly given: ReadonlyArray<readonly [Class, unknown]>;
  /** channels are declared and enabled: the server receives WebSocket connections */
  readonly realtime: boolean;
  start(o: MessagingStart): Promise<void>;
  /** the span of the event being handled, for logs and spans written outside a request */
  currentTrace(): { traceId: string; spanId: string; sampled: boolean } | undefined;
}

const PUBLISHER = "pso.channels.ChannelPublisher", DISPATCH = "pso.dispatch.Dispatch";
/** What a framework class carries so that a second copy of its package is recognised (@pso/http). */
const tokenOf = (c: unknown): string | undefined => (typeof c === "function" ? (Object.getOwnPropertyDescriptor(c, Symbol.for("pso.di.token"))?.value as { id?: string } | undefined)?.id : undefined);
const dependenciesOf = (c: unknown): unknown[] => (Reflect.getMetadata("design:paramtypes", c as object) as unknown[] | undefined) ?? [];
const firstLine = (e: unknown): string => String((e as Error)?.message ?? e).split("\n")[0]!;

/** Every problem of an error of @pso/dispatch, each with its code. */
function issuesOf(e: unknown, code: string): Issue[] {
  const x = e as { code?: unknown; issues?: Array<{ key?: string; code?: string; message: string }>; message?: string };
  const own = typeof x.code === "string" && x.code.startsWith("PSO_") ? x.code : code;
  if (Array.isArray(x.issues) && x.issues.length) return x.issues.map((i) => ({ code: i.code ?? own, message: `${i.key ? `${i.key}: ` : ""}${i.message}` }));
  const listed = (x.message ?? "").split("\n").filter((l) => /^\s*- /.test(l)).map((l) => l.replace(/^\s*- /, ""));
  return (listed.length ? listed : [firstLine(e)]).map((message) => ({ code: own, message }));
}
/** The package is optional: it is found where the project installed it. */
async function load<T>(name: string, reason: string, install: string): Promise<T> {
  try { return await import(name) as T; }
  catch (e) { return refuse(reason, [{ code: "PSO_PACKAGE_MISSING", message: (e as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND" ? `${name} is not installed: ${install}` : `${name} could not be loaded: ${firstLine(e)}` }]); }
}
const dispatchDeclared = (projectDir: string): boolean => { try { return (JSON.parse(readFileSync(join(projectDir, "pso.config.json"), "utf8")) as { dispatch?: { enabled?: unknown } }).dispatch?.enabled === true; } catch { return false; } };

/** True when a module declares channels: their callers are authenticated, so the keys must be there even without a protected route. */
export const usesChannels = (modules: MessagingOptions["modules"]): boolean => modules.some((m) => (m.def?.channels?.length ?? 0) > 0);

/** Loads and checks what the project declares. Nothing is connected and nothing is consumed before `start`. */
export async function prepareMessaging(o: MessagingOptions): Promise<Messaging> {
  const given: Array<readonly [Class, unknown]> = [];

  let dispatch: PreparedDispatch | undefined, dispatchTrace: DispatchPackage["currentDispatchTrace"];
  if (existsSync(join(o.appDir, "dispatch")) || o.env["PSO_DISPATCH_ENABLED"] === "true" || dispatchDeclared(o.projectDir)) {
    const pkg = await load<DispatchPackage>("@pso/dispatch", "dispatch is configured but cannot run", "run `pso dispatch:install <redis|rabbitmq|kafka>`");
    try { dispatch = await pkg.prepareDispatch({ appDir: o.appDir, projectDir: o.projectDir, source: o.service, env: o.env, log }); }
    catch (e) { return refuse("dispatch initialization failed", issuesOf(e, "PSO_DISPATCH_CONFIG")); }
    const d = dispatch;
    o.owned.add("dispatch", () => d.stop());
    given.push([pkg.Dispatch, d.dispatch]); dispatchTrace = pkg.currentDispatchTrace;
  }

  let channels: ChannelsPackage | undefined, config: ReturnType<ChannelsPackage["loadChannelsConfig"]> | undefined;
  const registry = usesChannels(o.modules) ? await (async () => {
    channels = await load<ChannelsPackage>("@pso/channels", "a module declares channels but they cannot run", "add it to the dependencies of the orchestrator (`pso make:channel` does)");
    given.push([channels.ChannelPublisher, new channels.ChannelPublisher()]);
    try { config = channels.loadChannelsConfig(o.projectDir, o.effective); } catch (e) { return refuse("invalid channels configuration", issuesOf(e, "PSO_CHANNEL_CONFIG")); }
    if (!config.enabled) return undefined;
    const r = new channels.ChannelRegistry(), problems = o.modules.flatMap((m) => (m.def?.channels?.length ? r.add(m.model.dir, m.def.channels as Class[]) : []));
    if (problems.length) refuse("channel declarations are invalid", problems.map((message) => ({ code: "PSO_CHANNEL_INVALID", message })));
    return r;
  })() : undefined;

  // a class of the application may inject Dispatch or ChannelPublisher through another copy of the package, or without having the feature
  for (const m of o.modules) for (const c of [...(m.def?.providers ?? []), ...(m.def?.controllers ?? []), ...(m.def?.channels ?? [])]) for (const d of dependenciesOf(c)) {
    const token = tokenOf(d);
    if ((token !== PUBLISHER && token !== DISPATCH) || given.some(([k]) => k === d)) continue;
    const same = given.find(([k]) => tokenOf(k) === token);
    if (same) { log("warn", "more than one copy of an @pso package is loaded: install a single one", { component: "di", code: "PSO_DUPLICATE_PACKAGE", dependency: (d as Class).name, requestedBy: (c as Class).name }); given.push([d as Class, same[1]]); }
    else if (token === PUBLISHER) given.push([d as Class, new (d as Class)()]); // without channels, publishing says that they are unavailable
    else refuse("a class injects Dispatch, which this project does not have", [{ code: "PSO_DISPATCH_CONFIG", message: `${(c as Class).name} injects Dispatch: run \`pso dispatch:install <redis|rabbitmq|kafka>\`` }]);
  }

  let health: Health = { status: "unknown" };
  if (dispatch) { const d = dispatch; o.telemetry.externals.dispatch = () => ({ metrics: d.dispatch.metrics?.() ?? null, health, backlog: d.backlog ? (d.backlog() ?? { sampledAt: null }) : null }) as never; }

  return {
    given, realtime: registry !== undefined,
    currentTrace() {
      const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(dispatchTrace?.()?.traceparent ?? "");
      return m ? { traceId: m[1]!, spanId: m[2]!, sampled: (parseInt(m[3]!, 16) & 1) === 1 } : undefined;
    },
    async start(s) {
      if (dispatch) {
        const d = dispatch;
        // an event published while a request is handled continues the trace of the request
        if (s.traces) d.runtime?.useTracer?.({ current: () => { const r = currentOrchestratorRequest(); return r ? { traceparent: traceparentOf(r.trace) } : undefined; }, export: (span: never) => s.otel?.dispatchSpan?.(span) });
        try { await d.start((c) => s.instance(c)); } catch (e) { return refuse("dispatch could not start", issuesOf(e, "PSO_DISPATCH_START")); }
        if (d.runtime) s.readiness.add({ name: "dispatch", required: !s.optional.has("dispatch"), probe: async () => {
          try { const h = await d.dispatch.health?.(); if (h) health = { status: h.status, ...(h.detail ? { detail: h.detail } : {}) }; return { up: h?.status === "up", ...(h?.detail ? { detail: h.detail } : {}) }; }
          catch (e) { health = { status: "down", detail: "health probe failed" }; throw e; }
        } });
      }
      if (channels && config && registry) {
        // the token of a connection is checked by the guard of the HTTP routes, and the scopes of a channel by the same rules
        const route = { module: "channels", method: "WS", path: config.path, scopes: [], roleSets: [] } as never;
        let c: Awaited<ReturnType<ChannelsPackage["attachChannels"]>>;
        try {
          c = await channels.attachChannels({
            server: s.server, registry, config, service: o.service, production: o.environment === "production",
            authenticate: async (authorization: string): Promise<Principal | undefined> => { const r = await s.guard?.({ headers: { authorization } } as unknown as IncomingMessage, route); return typeof r === "object" && r.allow && r.principal ? r.principal : undefined; },
            authorize: (principal: Principal, need: Parameters<SecurityRuntime["authorize"]>[1]) => (s.security ? s.security.authorize(principal, need, { route: "WS channels" }) : evaluate(principal, need)).allowed,
            resolve: (x: Class) => s.instance(x), resolveValidator: (x: Class) => s.instance(x) as FieldValidator,
          });
        } catch (e) { return refuse("channels could not start", [{ code: "PSO_CHANNEL_START", message: firstLine(e) }]); }
        o.owned.add("channels", () => c.close());
        o.telemetry.externals.channels = () => c.hub.metrics() as never;
        if (c.health) { const h = c.health; s.readiness.add({ name: "channels", required: !s.optional.has("channels"), probe: async () => { const r = await h(); return { up: r.status === "up", ...(r.detail ? { detail: r.detail } : {}) }; } }); }
      }
    },
  };
}
