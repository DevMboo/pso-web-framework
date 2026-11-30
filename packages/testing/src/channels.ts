// PSO Channels testing. Orchestrator side: a ChannelPublisher double that records what the application published. Browser side: the
// Channels facade FEIs and MEIs receive in their context, fed with events by the test and inspected for subscriptions left open.
import type { PsoChannelEvent, PsoChannelsFacade } from "@pso/frontend";
import { PsoAssertionError } from "./assert.ts";
import { diffValues } from "./diff.ts";

export class FakeChannelPublisher {
  readonly published: Array<{ channel: string; type: string; payload: unknown; correlationId?: string }> = [];
  async publish(channel: string, type: string, payload: unknown, opts: { correlationId?: string } = {}): Promise<{ eventId: string }> {
    this.published.push({ channel, type, payload, ...(opts.correlationId ? { correlationId: opts.correlationId } : {}) });
    return { eventId: `test-${this.published.length}` };
  }
  /** the Dispatch bridge path is covered by integration tests */
  async ingest(): Promise<void> { return undefined; }
  assertPublished(channel: string, type: string, payload?: unknown): void {
    const hit = this.published.filter((p) => p.channel === channel && p.type === type).pop();
    if (!hit) throw new PsoAssertionError({ message: `expected an event "${type}" on channel "${channel}"`, expected: `${channel} ${type}`, actual: this.published.map((p) => `${p.channel} ${p.type}`), operator: "channel", stackStart: this.assertPublished });
    if (payload !== undefined) {
      const d = diffValues(payload, hit.payload);
      if (d.length) throw new PsoAssertionError({ message: `the payload of "${type}" on "${channel}" is not the expected one`, expected: payload, actual: hit.payload, differences: d, operator: "channel", stackStart: this.assertPublished });
    }
  }
}

/** The facade a FEI/MEI receives as `context.channels`, driven by the test. */
export class FakeChannels implements PsoChannelsFacade {
  state: PsoChannelsFacade["state"] = "connected";
  readonly #subs = new Map<string, Set<(e: PsoChannelEvent) => void>>();
  readonly #states = new Set<(s: PsoChannelsFacade["state"]) => void>();
  #seq = 0;
  subscribe<T = unknown>(channel: string, onEvent: (event: PsoChannelEvent<T>) => void): () => void {
    const set = this.#subs.get(channel) ?? new Set<(e: PsoChannelEvent) => void>();
    set.add(onEvent as (e: PsoChannelEvent) => void); this.#subs.set(channel, set);
    return () => { set.delete(onEvent as (e: PsoChannelEvent) => void); if (!set.size) this.#subs.delete(channel); };
  }
  onStateChange(cb: (state: PsoChannelsFacade["state"]) => void): () => void { this.#states.add(cb); return () => { this.#states.delete(cb); }; }
  /** Delivers a server event to the subscribers of `channel`, as the orchestrator would. Returns how many listeners received it. */
  emit<T>(channel: string, type: string, payload: T): number {
    const ev: PsoChannelEvent<T> = { eventId: `test-${++this.#seq}`, type, channel, ts: new Date().toISOString(), payload };
    const list = [...(this.#subs.get(channel) ?? [])];
    for (const l of list) l(ev as PsoChannelEvent);
    return list.length;
  }
  setState(s: PsoChannelsFacade["state"]): void { this.state = s; for (const cb of [...this.#states]) cb(s); }
  /** channels with at least one open subscription (a component that unmounted must leave none behind) */
  get subscribed(): string[] { return [...this.#subs.keys()]; }
  get stateListeners(): number { return this.#states.size; }
  assertNoSubscriptions(): void {
    if (this.#subs.size || this.#states.size) throw new PsoAssertionError({ message: "subscriptions were left open (unsubscribe in the component's destroy/unmount hook)", expected: { channels: [], stateListeners: 0 }, actual: { channels: this.subscribed, stateListeners: this.#states.size }, operator: "subscriptions" });
  }
}
