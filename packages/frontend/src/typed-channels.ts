import type { PsoChannelEvent, PsoChannelsFacade } from "./contracts.ts";

/**
 * Typed subscriptions over the channel contracts that `pso frontend:contracts` generates. The generated file owns the types (each channel
 * pattern that declares an `events` contract, its event types and their payload DTOs); this function owns the mechanics: a channel name is
 * built from its pattern with checked parameter values, the subscription goes through the SAME `channels` facade the host gave the
 * microfrontend (one connection, shared subscriptions, re-authentication unchanged), and an event whose type the contract does not declare
 * never reaches a typed handler. It is a typing aid, not access control: the server still authorizes every subscription.
 */
export interface ChannelEntry { readonly params: readonly string[]; readonly events: readonly string[] }
export type ChannelTable = { readonly [pattern: string]: ChannelEntry };

/** The events of one channel as a union discriminated by `type`: `ChannelEventOf<{ "order.updated": OrderEvent }>`. */
export type ChannelEventOf<Events> = { [K in keyof Events & string]: PsoChannelEvent<Events[K]> & { type: K } }[keyof Events & string];

/** `"room.{roomId}.{userId}"` -> `"roomId" | "userId"`. */
export type ChannelParamNames<P extends string> = P extends `${string}{${infer N}}${infer R}` ? N | ChannelParamNames<R> : never;
/** The values of a pattern's parameters (each one segment: letters, digits, `_` and `-`). */
export type ChannelParams<P extends string> = { readonly [K in ChannelParamNames<P>]: string | number };

type Segments<S extends string> = S extends `${infer H}.${infer T}` ? [H, ...Segments<T>] : [S];
type NoSlash<S extends string> = S extends `/${infer R}` ? R : S;
type SegmentsMatch<N extends readonly string[], P extends readonly string[]> =
  N extends readonly [infer A extends string, ...infer AR extends string[]]
    ? P extends readonly [infer B extends string, ...infer BR extends string[]]
      ? B extends `{${string}}` ? (A extends "" ? false : SegmentsMatch<AR, BR>) : A extends B ? SegmentsMatch<AR, BR> : false
      : false
    : P extends readonly [] ? true : false;
/** The declared pattern a concrete channel name resolves to (segment by segment, as the server matches), or never. */
export type PatternOfChannel<Events, Name extends string> = string extends Name ? never
  : { [P in keyof Events & string]: SegmentsMatch<Segments<NoSlash<Name>>, Segments<NoSlash<P>>> extends true ? P : never }[keyof Events & string];
/** The event a concrete channel name delivers: the declared union for a known channel, `PsoChannelEvent<unknown>` for any other. */
export type ChannelEventFor<Events, Name extends string> = [PatternOfChannel<Events, Name>] extends [never]
  ? PsoChannelEvent<unknown>
  : PatternOfChannel<Events, Name> extends infer P ? (P extends keyof Events ? ChannelEventOf<Events[P]> : never) : never;

export interface TypedChannels<Events> {
  readonly state: PsoChannelsFacade["state"];
  /** A declared channel by its pattern and parameters: `subscribe("order.{orderId}", { orderId }, (e) => e.payload)`. Returns the unsubscribe function. */
  subscribe<P extends keyof Events & string>(pattern: P, params: ChannelParams<P>, onEvent: (event: ChannelEventOf<Events[P]>) => void): () => void;
  /** A concrete channel name: typed when it is a literal that matches a declared pattern; any other channel gets `PsoChannelEvent<unknown>`. */
  subscribe<N extends string>(channel: N, onEvent: (event: ChannelEventFor<Events, N>) => void): () => void;
  /** The concrete name of a declared channel: `name("order.{orderId}", { orderId: "o1" })` is `"order.o1"`. */
  name<P extends keyof Events & string>(pattern: P, params: ChannelParams<P>): string;
  onStateChange(cb: (state: PsoChannelsFacade["state"]) => void): () => void;
}

/** the same rule the server applies to a parameter value: one segment, never a dot */
const PARAM_VALUE = /^[A-Za-z0-9_-]{1,64}$/;
const normalize = (s: string): string => (s.startsWith("/") ? s.slice(1) : s);

function nameOf(table: ChannelTable, pattern: string, params: Readonly<Record<string, string | number>> | undefined): string {
  const entry = table[pattern];
  if (!entry) throw new Error(`unknown channel "${pattern}": it is not part of the orchestrator contract (run pso frontend:contracts)`);
  return normalize(pattern).split(".").map((seg) => {
    const m = /^\{(.+)\}$/.exec(seg);
    if (!m) return seg;
    const v = params?.[m[1]!];
    if (v === undefined || v === null || !PARAM_VALUE.test(String(v))) throw new Error(`channel "${pattern}" needs the parameter "${m[1]}" as one segment (letters, digits, _ and -)`);
    return String(v);
  }).join(".");
}

/** The declared pattern a concrete name matches at run time (segment count and literals, like the server). */
function patternOf(table: ChannelTable, name: string): string | undefined {
  const parts = normalize(name).split(".");
  for (const pattern of Object.keys(table)) {
    const segs = normalize(pattern).split(".");
    if (segs.length === parts.length && segs.every((s, i) => (/^\{.+\}$/.test(s) ? PARAM_VALUE.test(parts[i]!) : s === parts[i]))) return pattern;
  }
  return undefined;
}

export function typedChannels<Events>(channels: PsoChannelsFacade, table: ChannelTable): TypedChannels<Events> {
  const listen = (name: string, pattern: string | undefined, onEvent: (e: PsoChannelEvent) => void): (() => void) => {
    const declared = pattern ? new Set(table[pattern]!.events) : undefined;
    // an event type the contract does not declare would make the handler's type a lie: it is not delivered to a typed handler
    return channels.subscribe(name, (e) => { if (!declared || declared.has(e.type)) onEvent(e); });
  };
  return {
    get state() { return channels.state; },
    subscribe(channel: string, a: unknown, b?: unknown): () => void {
      if (typeof a === "function") return listen(channel, patternOf(table, channel), a as (e: PsoChannelEvent) => void);
      if (typeof b !== "function") throw new Error("subscribe needs an event handler");
      return listen(nameOf(table, channel, a as Record<string, string | number>), channel, b as (e: PsoChannelEvent) => void);
    },
    name: (pattern: string, params: Readonly<Record<string, string | number>>) => nameOf(table, pattern, params),
    onStateChange: (cb) => channels.onStateChange(cb),
  } as TypedChannels<Events>;
}
