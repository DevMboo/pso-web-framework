---
title: Delivery guarantees, retries, dead letters and idempotency
description: What at-least-once means in PSO Dispatch and exactly what the runtime does on success, failure and poison messages.
order: 10
status: implemented
keywords: [at least once, retry, backoff, dead letter, dlq, poison, idempotency, acknowledgement]
related: [dispatch/overview, dispatch/contracts, dispatch/operate/outbox, dispatch/providers]
---
> [!STATUS]
> Broker-side **delayed redelivery** (`retry.mode: delayed`, opt-in; the default stays the in-process retry) is implemented and verified against real Redis Streams, RabbitMQ and Kafka in the TypeScript, Spring, .NET, Laravel and Python runtimes: redelivery after the configured delay while other messages keep flowing, a scheduled retry surviving a consumer restart, attempts counted, and dead-lettering after the last attempt.
>
> **Not validated:** a retry scheduled by one runtime and consumed by another (the names and headers agree through a shared fixture only), and Kafka retry consumers across rebalances or several partitions.
>
> **By design:** exactly-once delivery. A broker and a database cannot be committed atomically, so delivery is at least once and handlers are idempotent.

**Guarantee: at-least-once.** A published event is delivered one or more times; handlers must be idempotent. PSO does not claim exactly-once, because a broker and a database cannot be committed atomically.

## What the consumer runtime does

1. Parse and validate the envelope, the version (`version` or `accepts`) and the payload schema.
2. If the event id was already processed by this group, acknowledge and skip (duplicate).
3. Run the handler. On success: record the id in the idempotency store, then **acknowledge** (acknowledgement is always after the handler).
4. On failure: retry with exponential backoff (`retry.max-attempts`, `initial-delay`, `max-delay`, `multiplier`). By default (`retry.mode: inline`) the retries run in-process and the message stays unacknowledged during them. With `retry.mode: delayed` the message is handed to the broker for the next attempt and the consumer moves on (see [Delayed redelivery](#delayed-redelivery)).
5. When attempts are exhausted: publish the original bytes to `<channel>.dlq` with headers `x-pso-reason`, `x-pso-attempts`, `x-pso-group`, `x-pso-original-channel`, `x-pso-dead-letter-id`, and only then acknowledge.
6. If publishing to the dead-letter channel fails, the message is **not** acknowledged and the transport redelivers it. With `dead-letter.enabled=false` an exhausted message is dropped and counted.

## When the broker does not answer

In an orchestrator (NestJS, Fastify or PSO), `Dispatch.publish` waits at most `dispatch.publishTimeout`, `5s` by default. In a Spring service, `PsoDispatch.publish` does the same with `pso.dispatch.publish-timeout`. A shorter outage only makes the request slower. After the limit the call fails with one of two errors, and an action that does not catch it answers `503`:

| Error of `publish` | Answer (`code`) | What happened to the event |
|---|---|---|
| `PSO_DISPATCH_UNAVAILABLE` | `503` `PSO_EVENT_NOT_SENT` | the broker was not reachable. The event was not sent and will not be delivered later: publishing it again is safe |
| `PSO_DISPATCH_TIMEOUT` | `503` `PSO_EVENT_NOT_CONFIRMED` | the event was sent and the broker did not confirm it. It may still be delivered: publish it again with the same `id`, and the consumers drop the duplicate |

```ts
await this.dispatch.publish("orders.placed", payload, { id: orderId });            // the same id when it is repeated
await this.dispatch.publish("orders.placed", payload, { timeoutMs: 2000 });        // another limit for one event
```

- Change the limit with `dispatch.publishTimeout` or `PSO_DISPATCH_PUBLISH_TIMEOUT`: `100ms` to `10m`. `0s` means no limit in an orchestrator, and 30 seconds in a Spring service.
- In Spring, both errors are a `BrokerUnavailableException`; `mayBeDelivered()` tells them apart. For one event: `publish(type, payload, new PsoDispatch.PublishInput(null, null, null, orderId, 2000))` gives the `id` and the limit in milliseconds.
- RabbitMQ answers `PSO_EVENT_NOT_SENT` at once while the connection is lost. Kafka repeats a request by itself, so an outage is usually `PSO_EVENT_NOT_CONFIRMED`.
- What the action did before publishing is not undone. When a saved record and its event must not be separated, use the [transactional outbox](/dispatch/operate/outbox) of the service.
- The relay of the outbox has its own limit of 15 seconds and repeats by itself. The services in the native runtimes keep the behaviour of their own client.

## When Redis loses its data

A Redis that restarts without persistence, or fails over to an empty replica, has no streams and no consumer groups any more. Running consumers create their groups again, from the start of the stream, and go on: events published after the loss are delivered, also those that arrived before the group existed again. Each recreation is a warning in the log of the service ("the consumer group did not exist in Redis any more and was created again").

What was only in the lost data is gone: events not consumed yet, scheduled retries, dead letters, and the record of handled event ids when it was in the same Redis. Use AOF or replication, and the [outbox](/dispatch/operate/outbox) when an event must not be lost.

With `dispatch.redis.streamCreation: "require"` (`pso.dispatch.redis.stream-creation: REQUIRE` in Spring) the consumer does not create the stream. It writes one error, and goes on when the stream exists again.

## Delayed redelivery

Opt-in. The default, `inline`, is the behaviour every earlier version had. With `delayed`, a failing message waits in the broker instead of in the consumer: other messages keep flowing, and a scheduled retry survives a consumer restart.

```json
{ "dispatch": { "retry": { "mode": "delayed", "maxAttempts": 4, "delays": ["10s", "1m", "10m"] } } }
```

| Key | Default | Meaning |
|---|---|---|
| `dispatch.retry.mode` | `inline` | `inline`: in-process backoff while the message stays unacknowledged. `delayed`: broker-side delayed redelivery |
| `dispatch.retry.delays` | none | delays after attempt 1, 2, ... (the last one repeats). Without it, the backoff numbers: `initialDelay * multiplier^(n-1)`, capped by `maxDelay`. Used by the delayed mode only |
| `dispatch.retry.maxAttempts` | `3` | attempts in total, the first one included, in both modes |

A consumer can declare its own policy: `@DispatchConsumer("orders.placed", { retry: { mode: "delayed", delays: ["30s"] } })` (or the `retry` option of `registerFunction`). The consumers of one channel and group share deliveries, so they must declare the same policy; start-up fails otherwise. Spring uses `pso.dispatch.retry.mode` and `pso.dispatch.retry.delays` ([Spring Dispatch](/backends/spring/dispatch)); the native runtimes use `PSO_DISPATCH_RETRY_MODE` and `PSO_DISPATCH_RETRY_DELAYS` ([native runtimes](/dispatch/native-runtimes)).

What happens in the delayed mode:

1. Each delivery runs the handler once. On failure, while attempts remain, the claim on the event id is released, the message is handed to the broker's retry topology of **this consumer group** (other groups are not affected), and only after the broker accepted it is the original acknowledged.
2. The copy is the same bytes: the same event id, idempotency key, envelope trace context and publisher signature. Headers `x-pso-attempt` (the attempt it will run) and `x-pso-retry-due` (epoch milliseconds) are added; the handler sees the attempt in its context, and each attempt is its own consumer span with `pso.dispatch.attempt`.
3. If the broker does not accept the copy, the original is **not** acknowledged and the transport redelivers it. A crash between the two steps means one extra attempt, never a lost message.
4. After the last attempt the message is dead-lettered exactly as in the inline mode (`x-pso-attempts` is the real attempt count).

| Provider | Where the message waits |
|---|---|
| Redis Streams | sorted set `<channel>:retry:<group>:delayed` (score = due time). Every consumer moves due entries every 250 ms, in one Lua step, into the stream `<channel>:retry:<group>`, which the group reads beside the channel. Scheduling is one Lua step too (`ZADD` + `XACK`) |
| RabbitMQ | per delay a durable queue `<prefix><channel>.<group>.retry.<ms>` with `x-message-ttl` whose expired messages are dead-lettered back into the group's queue. No plugin |
| Kafka | per delay a topic `<channel>.<group>.retry-<ms>ms`, read by the consumer group `<group>.retry`. A message that is not due yet pauses its partition until it is (no polling loop); offsets are committed after the message was handled or scheduled |

Each distinct delay is one queue or topic, so a policy may have at most 10 distinct delays; every delay must be between `100ms` and `168h` (7 days). Problems are reported at start-up as `PSO_DISPATCH_RETRY`, and a transport without delayed redelivery (the in-memory test adapter) refuses the mode with `PSO_DISPATCH_RETRY_MODE` instead of faking it. The names are the same in every runtime, so a consumer group can move between runtimes.

Things to know:

- The due time comes from the clock of the consumer that scheduled the retry (Redis, Kafka) or from the queue TTL (RabbitMQ). Keep instance clocks in sync; a skew only moves when a retry runs.
- A retry leaves the partition (Kafka) or stream order: messages with the same key are no longer handled strictly in order once one of them is being retried. Use the inline mode where per-key order matters more than throughput.
- Switching a group back to `inline` stops reading its retry topology. Let pending retries drain first, or they wait until the group uses `delayed` again. Retry queues and topics of delays you no longer use are not deleted.

**Poison messages** (invalid envelope, unsupported version, schema violation) skip retries and go straight to the dead-letter channel. Publishing validates the same rules, so poison only comes from other producers or older contracts.

## Idempotency

The key is `group:eventId`. The store is a stated choice, logged at every start (`dispatch idempotency store`). `dispatch.idempotency.store` is `auto` by default: the provider's own Redis when the provider is `redis`, otherwise this process's memory (`retention` 24h by default). The in-memory store does not survive restarts or span instances: after a restart, or on another instance, a redelivered event runs its handler again (production logs a warning about it). Set `dispatch.idempotency.store: "redis"` with `dispatch.idempotency.redisUrl: "${env:NAME}"` to give RabbitMQ and Kafka consumers the durable, shared store too. For durable, shared deduplication use the Redis store (TypeScript `RedisIdempotencyStore`; Java Redis starter store) or make the handler itself idempotent, for example with a unique constraint. Treat the store as an optimization; correctness belongs in the handler.

### Concurrent consumers: the claim

An event id is **claimed atomically before the handler runs** (one Lua step in Redis; in memory inside one process), so two instances that receive the same event at the same moment do not both run it. The first one takes a lease on `group:eventId`; the others wait for it and then acknowledge the event as a duplicate. The runtime renews the lease while the handler runs and turns it into the completion record afterwards. Both runtimes write the same keys and values, so Node and Java consumers of one group share them.

| Situation | What happens |
|---|---|
| the same event reaches several instances at once | one runs the handler; the others wait, see the completion and acknowledge (`duplicates`) |
| the handler fails (retries exhausted) | the claim is released and the event is dead-lettered; a replay or redelivery is handled, not treated as a duplicate |
| the consumer dies after claiming | nobody renews the lease; after `dispatch.idempotency.lease` (default `30s`; Spring `pso.dispatch.idempotency.lease`) another consumer may claim the event |
| another consumer still holds the claim after one lease period | the delivery is given back to the broker (`contended`) and redelivered |
| the store cannot be reached | the handler does **not** run; the message is given back to the broker and an error is logged. Unreachable never means "not seen" |
| completion cannot be recorded after the handler ran | the message is acknowledged and an error is logged: a later redelivery of that id runs the handler again |
| a renewal finds the lease gone (a consumer cut off from the store for longer than the lease) | the handler keeps running, another consumer may run it too; counted as `leaseLost` and logged |

**The guarantee is at-least-once, not exactly-once.** The claim removes the concurrent-duplicate window while the store is reachable and leases are renewed; it cannot undo an effect outside the store. A handler that charges a card, sends an e-mail or calls another service must carry its own idempotency key (the event id is a good one) or a unique constraint, because a crash between the effect and the completion record, a lost lease, or a redelivery after `retention` runs it again. A custom `IdempotencyStore` that implements only `has`/`add` keeps working, with the earlier non-atomic check.

## Limits you should know

- Inline retries (the default) are in-process: a failing message blocks its consumer slot (and, per partition or stream, the messages behind it) for the duration of the backoff. `retry.mode: delayed` moves the wait to the broker.
- If a consumer crashes, the transport redelivers (Redis `XAUTOCLAIM`, RabbitMQ requeue, Kafka uncommitted offset). Duplicates are expected after crashes.
- A delivery that finds another consumer working on the same event id occupies its consumer slot while it waits (at most one lease period).
- Ordering is only per key within a partition or queue (see [Providers](/dispatch/providers)).
- Dead letters are not replayed automatically. Inspect the `.dlq` channel with your broker tooling and republish deliberately.

## The numbers from a real run

A consumer whose handler always fails, with `max-attempts 3`: three `WARN consumer failed ... attempt=N` lines with a growing delay, the original message in `<channel>.dlq` with `x-pso-reason: handler-failed:Error` and `x-pso-attempts: 3`, nothing left pending in the consumer group, and the counters `failed 3, retried 2, deadLettered 2` (the second dead letter was a poison message, counted also as `poison 1`). The full transcript is in the [walkthrough](/dispatch/walkthrough).

## Common mistakes

- Assuming dead letters are replayed: they are not.
- A handler that cannot tolerate a repeat.
- Large `retry.max-attempts` with long inline delays on an ordered channel: the retried message blocks the ones behind it. Long waits belong in the delayed mode.
- Expecting per-key order to survive a delayed retry: the retried message is handled after the ones behind it.

## Troubleshooting

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| `503` with `PSO_EVENT_NOT_SENT` or `PSO_EVENT_NOT_CONFIRMED` | the broker did not answer within `dispatch.publishTimeout` (Spring: `pso.dispatch.publish-timeout`) | `pso dispatch:doctor` | start the broker or correct its address; see [When the broker does not answer](#when-the-broker-does-not-answer) |
| duplicates | all providers are at-least-once | the handler | make it idempotent; deduplicate on the event `id` |
| messages in `<channel>.dlq` (the `pso.dispatch.dead_letter_depth` gauge, Studio's Dispatch backlog panel) | the retry budget ended | the consumer logs under the message's correlation id | fix the cause, then replay deliberately |
| events lost when a service crashes between saving and publishing | publishing after the database commit is not atomic | the code path | use the transactional outbox ([tutorial](/tutorials/transactional-outbox)) |
| "the consumer group did not exist in Redis any more" in the log | Redis lost its data, or somebody deleted the stream | the restarts of Redis and its AOF setting | consuming goes on by itself; enable AOF or replication |
| Redis loses entries | trimming (`MAXLEN`) is approximate and persistence is the server's | the server's AOF setting and the stream length | size retention above the slowest consumer; enable AOF or replication |

Provider guarantees as printed by `pso dispatch:providers` are in [Checking Dispatch and what its errors mean](/dispatch/operate/diagnostics).

## Next steps

- [Walkthrough](/dispatch/walkthrough)
- [Outbox](/dispatch/operate/outbox)
