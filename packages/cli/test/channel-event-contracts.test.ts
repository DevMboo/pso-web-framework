import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildContract, diffContracts, renderContractTs, type OrchestratorContract } from "../src/frontend-contracts.ts";
import { typedChannels, type PsoChannelEvent, type PsoChannelsFacade } from "@pso/frontend";

/**
 * Typed Channels event payloads in the frontend contract: a registered, client-reachable `@Channel` that declares `events: { type: Dto }`
 * publishes its event types and payload DTOs; `createChannels(context.channels)` types `subscribe` from them. Read statically, never executed.
 */
const repo = resolve(import.meta.dirname, "..", "..", "..");
const commerce = join(repo, "support", "fixtures", "pso-commerce");
const config = JSON.parse(readFileSync(join(commerce, "pso.workspace.json"), "utf8"));
const cfg = { ...config, services: config.services.filter((s: { role?: string }) => s.role === "orchestrator").map((s: { path: string }) => ({ ...s, path: "gateway" })) };

const ORDER_EVENT = `import { Dto, Required, Optional, StringField, OneOf, ArrayOf } from "@pso/http";
import { OrderEventLine } from "./order-event-line.dto";

@Dto()
export class OrderEventDto {
  @Required() @StringField()
  orderId!: string;

  @Required() @OneOf("PLACED", "PAID", "SHIPPED")
  status!: "PLACED" | "PAID" | "SHIPPED";

  @Optional() @StringField()
  note!: string;

  @Required() @ArrayOf(OrderEventLine)
  lines!: OrderEventLine[];
}
`;
const ORDER_LINE = `import { Dto, Required, StringField, IntegerField } from "@pso/http";

@Dto()
export class OrderEventLine {
  @Required() @StringField()
  productId!: string;

  @Required() @IntegerField()
  quantity!: number;
}
`;
const ORDER_CANCELLED = `import { Dto, Required, StringField } from "@pso/http";

@Dto()
export class OrderCancelledDto {
  @Required() @StringField()
  orderId!: string;

  reason?: string;
}
`;
const CHANNELS = `import { Channel, OnSubscribe, Context, ChannelParam } from "@pso/channels";
import type { ChannelContext } from "@pso/channels";
import { Public } from "@pso/http";
import { OrderEventDto } from "./dto/order-event.dto";
import { OrderCancelledDto } from "./dto/order-cancelled.dto";
import { OrderEventLine } from "./dto/order-event-line.dto";

@Channel("order.{orderId}", { visibility: "private", publishers: ["orders"], events: { "order.updated": OrderEventDto, "order.cancelled": OrderCancelledDto } })
export class OrderChannel {
  @OnSubscribe()
  async authorize(@ChannelParam("orderId") orderId: string, @Context() context: ChannelContext): Promise<boolean> { return context.user !== null && orderId.length > 0; }
}

@Channel("order.{orderId}.line.{lineId}", { visibility: "private", events: { "line.changed": OrderEventLine } })
export class OrderLineChannel {
  @OnSubscribe()
  async authorize(@Context() context: ChannelContext): Promise<boolean> { return context.user !== null; }
}

@Channel("lobby", { visibility: "public" })
export class LobbyChannel {
  @OnSubscribe() @Public()
  authorize(): boolean { return true; }
}

@Channel("audit", { visibility: "internal", publishers: ["orders"], events: { "audit.written": OrderCancelledDto } })
export class AuditChannel {}

@Channel("draft.{id}", { visibility: "public", events: { "draft.saved": OrderCancelledDto } })
export class DraftChannel {}
`;

/** A copy of the Commerce gateway with channels: two with event contracts, one without, one internal, one not registered. */
function orchestratorWithChannels(root: string): void {
  cpSync(join(commerce, "gateway"), join(root, "gateway"), { recursive: true, filter: (s) => !/node_modules|dist|vendor/.test(s) });
  const mod = join(root, "gateway", "src", "routes", "orders");
  writeFileSync(join(mod, "dto", "order-event.dto.ts"), ORDER_EVENT);
  writeFileSync(join(mod, "dto", "order-event-line.dto.ts"), ORDER_LINE);
  writeFileSync(join(mod, "dto", "order-cancelled.dto.ts"), ORDER_CANCELLED);
  writeFileSync(join(mod, "order.channel.ts"), CHANNELS);
  const m = join(mod, "MODULE.pso.ts");
  writeFileSync(m, readFileSync(m, "utf8")
    .replace(`import { OrdersController } from "./orders.controller";`, `import { OrdersController } from "./orders.controller";\nimport { OrderChannel, OrderLineChannel, LobbyChannel, AuditChannel } from "./order.channel";`)
    .replace("providers: [],", "providers: [],\n  channels: [OrderChannel, OrderLineChannel, LobbyChannel, AuditChannel],"));
}

test("an orchestrator without channel event contracts keeps its contract and its generated file unchanged", () => {
  const c = buildContract(commerce, config);
  assert.equal(c.channels, undefined, "no channels key: the contract version of existing orchestrators does not move");
  const ts = renderContractTs(c);
  assert.doesNotMatch(ts, /ChannelEvents|createChannels|typedChannels/);
  const have = readFileSync(join(commerce, "frontend", "mei-orders", "src", "models", "contract.generated.ts"), "utf8");
  assert.equal(/ORCHESTRATOR_CONTRACT_VERSION = "([0-9a-f]+)"/.exec(have)?.[1], c.version, "the fixture's generated copy is still current");
});

test("declared channel events are published with their payload DTOs; undeclared, internal and unregistered channels are not", () => {
  const root = mkdtempSync(join(tmpdir(), "pso-chc-"));
  try {
    orchestratorWithChannels(root);
    const c = buildContract(root, cfg);
    assert.deepEqual(c.channels, [
      { pattern: "order.{orderId}", params: ["orderId"], events: { "order.cancelled": "OrderCancelledDto", "order.updated": "OrderEventDto" } },
      { pattern: "order.{orderId}.line.{lineId}", params: ["orderId", "lineId"], events: { "line.changed": "OrderEventLine" } },
    ]);
    for (const n of ["OrderEventDto", "OrderEventLine", "OrderCancelledDto"]) assert.ok(c.dtos[n], `${n} is published`);
    assert.notEqual(c.version, buildContract(commerce, config).version, "event contracts are part of the version");
    const ts = renderContractTs(c);
    assert.match(ts, /import \{ typedOperations, typedChannels, type PsoApi, type PsoChannelsFacade \} from "@pso\/frontend";/);
    assert.match(ts, /export interface ChannelEvents \{\n  "order\.\{orderId\}": \{ "order\.cancelled": OrderCancelledDto; "order\.updated": OrderEventDto \};\n  "order\.\{orderId\}\.line\.\{lineId\}": \{ "line\.changed": OrderEventLine \};\n\}/);
    assert.match(ts, /"order\.\{orderId\}": \{ params: \["orderId"\], events: \["order\.cancelled","order\.updated"\] \},/);
    assert.match(ts, /export interface OrderEventDto \{\n  orderId: string;\n  status: "PLACED" \| "PAID" \| "SHIPPED";\n  note\?: string;\n  lines: OrderEventLine\[\];\n\}/, "@Optional() makes an event field optional; the rest is complete");
    assert.match(ts, /export interface OrderCancelledDto \{\n  orderId: string;\n  reason\?: string;\n\}/);
    assert.match(ts, /export const createChannels = \(channels: PsoChannelsFacade\) => typedChannels<ChannelEvents>\(channels, channelContracts\);/);
    assert.doesNotMatch(ts, /lobby|audit|draft|publishers/, "no channel without events, no internal or unregistered channel, no publishers");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an event naming a class that is not a @Dto is refused with the channel and the reason", () => {
  const root = mkdtempSync(join(tmpdir(), "pso-chc2-"));
  try {
    orchestratorWithChannels(root);
    const f = join(root, "gateway", "src", "routes", "orders", "order.channel.ts");
    writeFileSync(f, readFileSync(f, "utf8").replace('"order.cancelled": OrderCancelledDto', '"order.cancelled": NoSuchDto'));
    assert.throws(() => buildContract(root, cfg), /channel "order\.\{orderId\}": event "order\.cancelled" names "NoSuchDto", but no @Dto\(\) class of that name exists/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("channel contract changes are classified: removed channels, events or payload types break frontends, additions do not", () => {
  const root = mkdtempSync(join(tmpdir(), "pso-chc3-"));
  try {
    orchestratorWithChannels(root);
    const prev = buildContract(root, cfg);
    const clone = (): OrchestratorContract => JSON.parse(JSON.stringify(prev));
    assert.deepEqual(diffContracts(prev, clone()), { breaking: [], additive: [] });
    const none = clone(); delete none.channels;
    assert.ok(diffContracts(none, prev).additive.some((x) => /channel order\.\{orderId\} now declares events/.test(x)));
    assert.deepEqual(diffContracts(none, prev).breaking, []);
    const add = clone(); add.channels![0]!.events["order.paid"] = "OrderEventDto";
    assert.deepEqual(diffContracts(prev, add).breaking, []); assert.ok(diffContracts(prev, add).additive.some((x) => /event "order\.paid" is now declared/.test(x)));
    const brk = clone();
    delete brk.channels![0]!.events["order.cancelled"];
    brk.channels![0]!.events["order.updated"] = "OrderCancelledDto";
    brk.channels!.splice(1, 1);
    brk.dtos["OrderEventDto"]!.find((f) => f.name === "status")!.optional = true;
    const b = diffContracts(prev, brk).breaking.join("\n");
    for (const re of [/event "order\.cancelled" is no longer declared/, /the payload of "order\.updated" changed from OrderEventDto to OrderCancelledDto/, /channel order\.\{orderId\}\.line\.\{lineId\} no longer declares events/, /OrderEventDto\.status: became optional/]) assert.match(b, re);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the generated channel types compile, and the compiler rejects wrong patterns, parameters, event types and payload use (React, Angular, Vue)", () => {
  const root = mkdtempSync(join(tmpdir(), "pso-chc4-"));
  // inside the repository's node_modules so the frameworks and the built @pso packages resolve as in a real project
  const dir = mkdtempSync(join(repo, "node_modules", ".pso-chc-types-"));
  try {
    orchestratorWithChannels(root);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "contract.generated.ts"), renderContractTs(buildContract(root, cfg)));
    writeFileSync(join(dir, "src", "use.ts"), `import type { PsoChannelEvent } from "@pso/frontend";
import { usePsoContext } from "@pso/frontend-react";
import { usePsoContext as useVueContext } from "@pso/frontend-vue";
import { injectPsoContext } from "@pso/frontend-angular";
import { createChannels, type OrderEventDto, type OrderCancelledDto, type OrderEventLine } from "./contract.generated.ts";

export function react(orderId: string) {
  const channels = createChannels(usePsoContext().channels);
  return channels.subscribe("order.{orderId}", { orderId }, (e) => {
    if (e.type === "order.updated") { const p: OrderEventDto = e.payload; const s: "PLACED" | "PAID" | "SHIPPED" = p.status; const n: number = p.lines[0]!.quantity; return [s, n]; }
    const c: OrderCancelledDto = e.payload;
    // @ts-expect-error a cancellation has no status
    void e.payload.status;
    return c;
  });
}
export function angular() {
  const channels = createChannels(injectPsoContext()().channels);
  channels.subscribe("order.{orderId}.line.{lineId}", { orderId: "o1", lineId: 3 }, (e) => { const l: OrderEventLine = e.payload; const t: "line.changed" = e.type; return [l, t]; });
  // a literal channel name resolves to its declared pattern, segment by segment
  channels.subscribe("order.o1", (e) => { const t: "order.updated" | "order.cancelled" = e.type; return t; });
  channels.subscribe("order.o1.line.l2", (e) => { const l: OrderEventLine = e.payload; return l; });
  return channels.name("order.{orderId}", { orderId: "o1" });
}
export function vue(name: string) {
  const channels = createChannels(useVueContext().value.channels);
  // an undeclared channel, or a name only known at run time, still works: its payload is unknown
  channels.subscribe("lobby", (e) => { const u: PsoChannelEvent<unknown> = e; return u; });
  channels.subscribe(name, (e) => { const u: unknown = e.payload; return u; });
  // @ts-expect-error an unknown payload is not a DTO
  channels.subscribe(name, (e) => { const p: OrderEventDto = e.payload; return p; });
  // @ts-expect-error not a declared channel pattern
  channels.subscribe("order.{id}", { id: "1" }, () => {});
  // @ts-expect-error a missing pattern parameter
  channels.subscribe("order.{orderId}.line.{lineId}", { orderId: "o1" }, () => {});
  // @ts-expect-error not an event type of the channel
  channels.subscribe("order.{orderId}", { orderId: "o1" }, (e) => e.type === "order.deleted");
  // @ts-expect-error the payload of order.updated is not a line
  channels.subscribe("order.{orderId}", { orderId: "o1" }, (e) => { if (e.type === "order.updated") { const l: OrderEventLine = e.payload; return l; } return undefined; });
}
`);
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true, lib: ["ES2023", "DOM"], types: [] }, include: ["src"] }));
    const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");
    const r = spawnSync(process.execPath, [tsc, "-p", dir], { encoding: "utf8", timeout: 180_000 });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); }
});

test("typedChannels: names are built from checked parameters, the host's facade is used, and undeclared event types never reach a typed handler", () => {
  const subs: Array<{ channel: string; cb: (e: PsoChannelEvent) => void; off: boolean }> = [];
  const facade: PsoChannelsFacade = {
    state: "connected",
    subscribe(channel, cb) { const s = { channel, cb: cb as (e: PsoChannelEvent) => void, off: false }; subs.push(s); return () => { s.off = true; }; },
    onStateChange: () => () => {},
  };
  const table = { "order.{orderId}": { params: ["orderId"], events: ["order.updated"] }, "lobby": { params: [], events: ["lobby.joined"] } } as const;
  type Events = { "order.{orderId}": { "order.updated": { orderId: string } }; "lobby": { "lobby.joined": { who: string } } };
  const ch = typedChannels<Events>(facade, table);
  const got: string[] = [];
  const off = ch.subscribe("order.{orderId}", { orderId: "o-1_A" }, (e) => got.push(`${e.type}:${e.payload.orderId}`));
  assert.equal(subs[0]!.channel, "order.o-1_A");
  const ev = (type: string, payload: unknown): PsoChannelEvent => ({ eventId: "1", type, channel: "order.o-1_A", ts: "t", payload });
  subs[0]!.cb(ev("order.updated", { orderId: "o-1_A" }));
  subs[0]!.cb(ev("order.deleted", { orderId: "o-1_A" }));
  assert.deepEqual(got, ["order.updated:o-1_A"], "an event type the contract does not declare is not delivered to the typed handler");
  off(); assert.equal(subs[0]!.off, true, "the unsubscribe function is the host's");
  assert.throws(() => ch.subscribe("order.{orderId}", { orderId: "a.b" }, () => {}), /needs the parameter "orderId" as one segment/, "a value can never add a segment");
  assert.throws(() => ch.subscribe("order.{orderId}", {} as never, () => {}), /needs the parameter "orderId"/);
  assert.throws(() => ch.subscribe("nope" as never, {} as never, () => {}), /unknown channel "nope"/);
  assert.equal(ch.name("order.{orderId}", { orderId: 42 }), "order.42");
  // a concrete name: a declared one is filtered by its contract, any other passes everything through
  const seen: string[] = [];
  ch.subscribe("order.o2", (e) => seen.push(e.type));
  ch.subscribe("room.r1", (e) => seen.push(e.type));
  subs[1]!.cb({ ...ev("order.updated", {}), channel: "order.o2" }); subs[1]!.cb({ ...ev("order.other", {}), channel: "order.o2" });
  subs[2]!.cb({ ...ev("room.message", {}), channel: "room.r1" });
  assert.deepEqual(seen, ["order.updated", "room.message"]);
  assert.equal(subs.length, 3, "nothing was subscribed for the three mistakes");
});
