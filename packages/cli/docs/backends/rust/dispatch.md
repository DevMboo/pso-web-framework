---
title: Rust Dispatch
description: PSO Dispatch in a Rust service - installing Redis Streams, RabbitMQ or Kafka, declaring events, publishing directly or through the transactional outbox, generated consumers, retries, idempotency, dead letters and configuration.
order: 6
status: partial
keywords: [rust, dispatch, events, publish, consumer, handler, outbox, redis, rabbitmq, amqp, kafka, make:dispatch-event, make:dispatch-handler, ConsumeContext, idempotency, experimental]
related: [dispatch/overview, dispatch/native-runtimes, dispatch/operate/outbox, dispatch/operate/reliability, backends/rust/database, backends/rust/testing, backends/rust/configuration]
---
> [!STATUS]
> **Not implemented:** the producer and consumer spans of Dispatch, in the experimental Rust runtime. Redis Streams, RabbitMQ, Kafka, the transactional outbox and `pso make:dispatch-handler` work.

PSO Dispatch carries events between services: a Rust service publishes the same canonical envelope, signed the same way, as a Spring Boot, Node, ASP.NET Core, Laravel, FastAPI or Django service, and consumes theirs. The runtime is the `pso-dispatch` crate, which the `pso` crate re-exports. It speaks to Redis, RabbitMQ and Kafka with PSO's own clients (`pso-redis`, `pso-amqp` for AMQP 0-9-1 and `pso-kafka`, TLS through rustls), so a service adds no dependency. Consumers and the outbox relay start with the service and stop with it: there is no separate worker process. The cross-runtime picture is on [Dispatch in the native runtimes](/dispatch/native-runtimes).

## 1. Install the provider

A new service has Dispatch disabled. Choose the broker once, Redis Streams, RabbitMQ or Kafka:

```bash
pso dispatch:install redis --service catalog
```

```text evidence="expected"
dispatch/pso.dispatch.json: provider redis (enabled stays false)
.infra/dispatch/redis.compose.yml: a local development broker (not started by PSO)
```

`pso dispatch:install rabbitmq --service catalog` and `pso dispatch:install kafka --service catalog` do the same for RabbitMQ and Kafka (`.infra/dispatch/rabbitmq.compose.yml`, `.infra/dispatch/kafka.compose.yml`). Nothing is added to `Cargo.toml` in any case.

`dispatch/pso.dispatch.json` records the choice and becomes the default of `PSO_DISPATCH_PROVIDER` and `PSO_DISPATCH_ENABLED` for `pso dev` and the infrastructure environments. Set `"enabled": true` there, or `PSO_DISPATCH_ENABLED=true` in an environment, and give the broker address in `PSO_DISPATCH_REDIS_URL`, `PSO_DISPATCH_RABBITMQ_URL` (in `services/catalog/.env` when it carries a password) or `PSO_DISPATCH_KAFKA_BROKERS`.

## 2. Declare the event

Events are contracts in `dispatch/<service>.events.json`, the same files as in every runtime. Publishing or consuming an undeclared event is refused, so declare it first:

```bash
pso make:dispatch-event catalog.product-created --service catalog --fields "productId:string,sku:string" --key productId
pso make:dispatch-event orders.placed --consume-only --service catalog
```

The first is an event this service publishes; the second, with `--consume-only`, is the declaration of another service's event this one consumes (`"publish": false`). `pso dispatch:validate` checks every service's declarations against each other, and `pso make:test <event> --type contract` writes a contract test ([Testing](/backends/rust/testing)).

## 3. Publish

`State` carries `dispatch: Option<Dispatch>`: `Some` when `PSO_DISPATCH_ENABLED=true`.

**Directly**, when the event does not have to agree with a database change. `publish` validates the payload against the declared schema, builds the envelope, signs it when the service has a signing key, and returns once the broker accepted it (Redis: the entry was added; RabbitMQ: the publisher confirm of a persistent message routed to a durable queue; Kafka: every in-sync replica has the record, `acks=all` with an idempotent producer):

```rust title="src/modules/products/service.rs (your code)"
use pso::{PublishOptions, Problem};

if let Some(dispatch) = &state.dispatch {
    let payload = pso::json::object! { "productId" => product.id.to_string(), "sku" => product.sku.as_str() };
    dispatch.publish("catalog.product-created", payload, PublishOptions::default()).await.map_err(|_| Problem::internal())?;
}
```

A failure (`PSO_DISPATCH_TIMEOUT`, `PSO_DISPATCH_PUBLISH_FAILED`) means the event was not sent: the change it describes may already be committed. When that must not happen, use the outbox. On RabbitMQ, an event no consumer group has bound a queue to yet is refused with `PSO_DISPATCH_UNROUTABLE` rather than dropped: start a consumer of the channel first, or publish through the outbox, which tries again.

**Through the transactional outbox**, when the event must exist if and only if the change commits. `pso dispatch:outbox` writes the table's migration, numbered after the last one, and turns the relay on:

```bash
pso dispatch:outbox --service catalog
```

```text evidence="expected"
migrations/V2__pso_outbox.sql: the pso_outbox table
dispatch/pso.dispatch.json: outbox true (PSO_DISPATCH_OUTBOX_ENABLED=true in pso dev and the environments)
```

Then `store` the event in the transaction that changes the data. It takes the transaction, so there is no way to store an event outside one; a rollback discards it with the data:

```rust title="src/modules/products/service.rs (your code)"
let mut db = state.db.get().await?;
let mut tx = db.transaction().await?;
let product = repository::insert(&mut tx, id, input, active, Timestamp::now()).await?;
if let Some(dispatch) = &state.dispatch {
    let payload = pso::json::object! { "productId" => product.id.to_string(), "sku" => product.sku.as_str() };
    dispatch.store(&mut tx, "catalog.product-created", payload, &PublishOptions::default()).await.map_err(|_| Problem::internal())?;
}
tx.commit().await?;
```

The relay publishes pending rows after the commit, signed at that moment over the stored bytes, and marks them published once the broker accepted them. Several replicas may relay at once: rows are locked with `FOR UPDATE SKIP LOCKED`. A row that fails waits `min(300 s, 2 s x 2^attempts)` before the next attempt, and is given up after 20 attempts (`failed_at` set, kept). The table, the back-off and the replay of failed rows are those of every runtime ([Outbox](/dispatch/operate/outbox)). Delivery stays at least once: a crash between the acknowledgement and the update publishes the row again, with the same event id, and consumers deduplicate on it.

## 4. Consume

`pso make:dispatch-handler` writes the consumer of a declared event and registers it:

```bash
pso make:dispatch-handler orders.placed --service catalog
```

```rust title="src/consumers/orders_placed.rs"
pub fn register(dispatch: &Dispatch, context: &Context) -> Result<(), DispatchError> {
    let db = context.db.clone();
    dispatch.handle("orders.placed", HandlerOptions::default(), move |payload: Value, event: ConsumeContext| {
        let db = db.clone();
        async move { handle(&db, &payload, &event).await }
    })
}

async fn handle(db: &Pool, payload: &Value, event: &ConsumeContext) -> Result<(), HandlerError> {
    let _connection = db.get().await?;
    let _ = (payload, event);
    Ok(())
}
```

`handle` is yours: the payload was already validated against the declared schema. `event.envelope` is the whole envelope (id, correlation id, trace); `event.verified_source` names the publisher only when its signature verified, so never decide on `event.envelope.source`. The command lists the consumer in `src/app/dispatch.rs`, which the service registers at start:

```rust title="src/app/dispatch.rs"
const CONSUMERS: &[Register] = &[
    crate::consumers::orders_placed::register,
    // pso:dispatch-consumers
];
```

A consumer of an event `dispatch/*.events.json` does not declare stops the start with its name. `--group <name>` puts the consumer in another consumer group (default: the service name); `pso dispatch:consumers` lists every consumer of the workspace.

What happens to each message, as in every runtime:

- **Once per event id.** Before the handler runs, PSO claims `<group>:<event id>` in Redis (`PSO_DISPATCH_IDEMPOTENCY_STORE=redis`) and renews the claim while it runs. The default store is Redis with the Redis provider and memory with RabbitMQ and Kafka; production refuses memory, so a RabbitMQ or Kafka service sets `PSO_DISPATCH_IDEMPOTENCY_STORE=redis` and `PSO_DISPATCH_IDEMPOTENCY_REDIS_URL`. A redelivered event that was handled is acknowledged without running the handler again (`pso_dispatch_duplicates_total`).
- **Retries.** An `Err` is retried `PSO_DISPATCH_RETRY_MAX_ATTEMPTS` times with back-off, in the process (`inline`, the default) or through the broker (`PSO_DISPATCH_RETRY_MODE=delayed`, with `PSO_DISPATCH_RETRY_DELAYS`), so a long delay does not hold a consumer. On Redis the group's delay set and retry stream hold the message; on RabbitMQ one TTL queue per delay, `pso.<channel>.<group>.retry.<ms>`, sends it back to the group's queue (no plugin); on Kafka one topic per delay, `<channel>.<group>.retry-<ms>ms`, is read by the group `<group>.retry`, which waits for each record's due time. A panic in a handler is a failure like any other.
- **Dead letters.** A message that cannot be handled goes to `<channel>.dlq` with `x-pso-reason`, `x-pso-attempts`, `x-pso-group`, `x-pso-original-channel` and `x-pso-dead-letter-id`. A message that is not an envelope goes there at once (`PSO_DISPATCH_ENVELOPE_INVALID`).
- **Acknowledgement last.** A message is acknowledged only after it was handled or dead-lettered. On Redis, a consumer that crashed leaves its messages pending and another one takes them over after 60 seconds; on RabbitMQ the broker gives the unacknowledged messages of a closed connection to another consumer at once, and a released message waits one second before it goes back to its queue; on Kafka the offset is committed only after the message was handled or dead-lettered, so a message being retried holds the later messages of its partition, and a member that stops leaves its group at once so the others take its partitions.

The RabbitMQ topology is that of every runtime: a durable topic exchange `pso.<channel>` (routing key: the event type), a durable queue `pso.<channel>.<group>` bound with `#`, persistent messages, prefetch = `PSO_DISPATCH_CONCURRENCY`, and `pso.<channel>.dlq` (routing key `dead`) declared by every consumer. After a lost connection the service connects again, with a back-off of up to 10 seconds, and declares its queues again.

The Kafka topology is that of every runtime too: one topic per channel, the event key as the record key (so the events of one key stay in order within their partition), consumer groups that start from the earliest offset, and `<channel>.dlq`. Missing topics are created with one partition and replication factor 1, as in the other runtimes; create them in advance, with the partitions and replication you need, where that matters. A compressed record batch is refused (its partition waits and the error is logged): producers of the channel must not compress.

## 5. Configuration

Every variable is in the service's `.env.development`, commented, with its default ([Configuration](/backends/rust/configuration)):

| Variable | Default | What it does |
|---|---|---|
| `PSO_DISPATCH_ENABLED` | `false` | starts Dispatch |
| `PSO_DISPATCH_PROVIDER` | none | `redis`, `rabbitmq`, `kafka`, or `memory` in tests (refused in production) |
| `PSO_DISPATCH_REDIS_URL` | none | `redis://[user:password@]host[:port][/db]`, or `rediss://` for TLS |
| `PSO_DISPATCH_REDIS_CA_FILE` | none | the authority of a `rediss://` server with its own |
| `PSO_DISPATCH_RABBITMQ_URL` | none | `amqp://[user:password@]host[:port][/vhost]` (`%2F` is `/`), or `amqps://` for TLS; `?heartbeat=<seconds>` (default 15) |
| `PSO_DISPATCH_RABBITMQ_CA_FILE` | none | the authority of an `amqps://` server with its own |
| `PSO_DISPATCH_KAFKA_BROKERS` | none | `host:port,host:port` (or `KAFKA_BROKERS`) |
| `PSO_DISPATCH_KAFKA_SSL` | `false` | TLS to every broker |
| `PSO_DISPATCH_KAFKA_CA_FILE` | none | the authority of brokers with their own |
| `PSO_DISPATCH_CONCURRENCY` | `1` | messages one consumer group handles at once |
| `PSO_DISPATCH_RETRY_MAX_ATTEMPTS` | `3` | attempts before the dead-letter channel |
| `PSO_DISPATCH_RETRY_MODE` | `inline` | `inline` or `delayed` |
| `PSO_DISPATCH_IDEMPOTENCY_STORE` | `redis` with Redis, `memory` otherwise | `redis` or `memory` (refused in production) |
| `PSO_DISPATCH_OUTBOX_ENABLED` | `false` | runs the outbox relay |
| `PSO_DISPATCH_TRUST_MODE` | `off` | `off`, `permissive` or `required` publisher verification |

Production requires publisher authentication: `PSO_DISPATCH_SIGNING_KEY` on publishers and `PSO_DISPATCH_TRUST_KEY_<SERVICE>` on consumers, both secrets of 32 characters or more ([Reliability](/dispatch/operate/reliability)). An invalid value stops the start with the variable's name.

## 6. Health and metrics

With Dispatch enabled, `/health/ready` has a `dispatch` check (Redis answers `PING`; the RabbitMQ connection is open, "connection lost; reconnecting" otherwise; a Kafka broker answers a metadata request), and `/metrics` adds the series of every runtime: `pso_dispatch_published_total`, `pso_dispatch_consumed_total`, `pso_dispatch_failed_total`, `pso_dispatch_retried_total`, `pso_dispatch_dead_lettered_total`, `pso_dispatch_duplicates_total`, `pso_dispatch_untrusted_total`, and the gauges `pso_dispatch_consumer_lag`, `pso_dispatch_consumer_pending` and `pso_dispatch_dead_letter_depth` (sampled every `PSO_DISPATCH_BACKLOG_INTERVAL`; on RabbitMQ the lag is the ready messages of the group's queue, and AMQP does not report pending ones; on Kafka it is the end offsets minus the group's committed offsets). `pso dispatch:health` reads them.

## What is not available yet

- **Spans.** The trace context travels in the envelope (`PublishOptions::traceparent`), but the Rust runtime does not export producer and consumer spans.
