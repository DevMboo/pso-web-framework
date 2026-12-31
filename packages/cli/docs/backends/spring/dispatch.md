---
title: Dispatch configuration
description: The pso.dispatch.* settings, the provider starters and the Spring Boot API for events.
order: 50
status: implemented
keywords: [dispatch, pso.dispatch, redis, rabbitmq, kafka, outbox, idempotency, pso-dispatch-api, PsoEventHandler]
related: [dispatch/overview, dispatch/operate/reliability, dispatch/operate/outbox, backends/spring/configuration]
---
Every generated service carries the dispatch settings, **disabled**:

```yaml
pso:
  dispatch:
    enabled: false
    provider: none
```

With these defaults no broker is contacted, no consumer starts, no topic is created and `PsoDispatch` is a `Disabled` bean that fails clearly if used. Activate with `pso dispatch:install <redis|rabbitmq|kafka>` and `enabled: true` ([Installation](/dispatch/installation)).

## Settings

| Property | Default | Meaning |
|---|---|---|
| `pso.dispatch.enabled` | `false` | master switch |
| `pso.dispatch.provider` | `none` | `redis`, `rabbitmq` or `kafka`; must match the installed starter |
| `pso.dispatch.max-message-size` | `1MB` | upper bound for one envelope |
| `pso.dispatch.publish-timeout` | `5s` | how long `publish` waits for the broker: `100ms` to `10m`, or `0s` for the 30 seconds of the transport. After it, a request that does not catch the error answers `503` ([what happened to the event](/dispatch/operate/reliability#when-the-broker-does-not-answer)) |
| `consumer.concurrency` / `consumer.batch-size` | `1` / `10` | parallel handlers and read batch |
| `retry.enabled`, `max-attempts`, `initial-delay`, `max-delay`, `multiplier` | `true`, `3`, `1s`, `30s`, `2.0` | retry budget and backoff |
| `retry.mode` | `inline` | `inline`: in-process backoff while the message stays unacknowledged; `delayed`: broker-side delayed redelivery (below) |
| `retry.delays` | empty | explicit delays after attempt 1, 2, ... (`5s,30s,5m`; the last one repeats); empty = `initial-delay * multiplier^(n-1)`, capped by `max-delay`. Used by the delayed mode only |
| `dead-letter.enabled` | `true` | exhausted and poison messages go to `<channel>.dlq` |
| `idempotency.retention` | `24h` | how long processed ids are remembered |
| `outbox.enabled` and `outbox.*` | `false` | [transactional outbox](/dispatch/operate/outbox) |
| `redis.*`, `rabbitmq.*`, `kafka.*` | environment references | the provider block written by the installer |

### Delayed redelivery (`retry.mode: delayed`)

```yaml
pso:
  dispatch:
    retry:
      mode: delayed
      max-attempts: 4
      delays: [5s, 30s, 5m]
```

Each delivery runs the handler once. On failure, while attempts remain, the message (same bytes, same event id, signature still valid) is handed to the broker's delay topology with the headers `x-pso-attempt`, `x-pso-retry-due`, `x-pso-group` and `x-pso-original-channel`, and the original is acknowledged only after the broker accepted the copy; if scheduling fails the message is given back to the transport. The consumer is never blocked by a retry, and scheduled retries survive a restart because they live in the broker. After the last attempt the message goes to `<channel>.dlq` exactly as in inline mode (`x-pso-attempts` = the last attempt). `ConsumeContext.attempt()` and the `pso.dispatch.attempt` span attribute come from `x-pso-attempt`.

| Provider | Delay topology (per consumer group, one per distinct delay) |
|---|---|
| Redis | sorted set `<channel>:retry:<group>:delayed` moved every ~250 ms into the stream `<channel>:retry:<group>`, which the group also reads |
| RabbitMQ | durable queue `<prefix><channel>.<group>.retry.<ms>` with `x-message-ttl` that dead-letters back into the group's queue (no plugin) |
| Kafka | topic `<channel>.<group>.retry-<ms>ms`, read by the consumer group `<group>.retry` (paused until the due time) |

Validation at start-up (`PSO_DISPATCH_RETRY`): `mode` must be `inline` or `delayed`, every delay between `100ms` and `7d`, and at most 10 distinct delays in delayed mode. The names are identical in every PSO runtime, so a consumer group can move between runtimes. Keep instance clocks in sync: skew only shifts when a retry runs.

## Start-up validation

`enabled=true` without a provider, without the matching starter on the classpath, with a different installed provider, or with no declared events stops the service with a message naming the fix (for example `pso dispatch:install redis`). Invalid declarations list every problem and start nothing. In production (the `prod` / `production` profile, or `PSO_ENV=production`) `pso.dispatch.trust.mode=off` also stops the service unless `pso.dispatch.allow-unauthenticated=true` declares the legacy mode ([publisher authentication](/dispatch/operate/security-and-observability)).

With `enabled=false` (the generated default) nothing connects. `PsoDispatch` and, for code that injects it, `Outbox` are placeholders: the service starts, and publishing or storing an event fails with `PSO_DISPATCH_DISABLED`, so a transaction that tried to store an event rolls back instead of losing it. With dispatch enabled there is no placeholder outbox: code that needs `Outbox` while `pso.dispatch.outbox.enabled` is false fails at start-up.

## API

`pso-dispatch-api` provides `PsoDispatch` (publish, health, metrics), `@PsoEventHandler`, `ConsumeContext` and the shared envelope and schema validator; it has no broker client on its classpath. Events are declared in `src/main/resources/dispatch/*.events.json` ([Declaring events](/dispatch/events-and-consumers)). The delivery guarantee is at-least-once; exactly-once is not claimed ([Reliability](/dispatch/operate/reliability)).

## What a Spring consumer does at run time

The same envelope, retry, dead-letter and acknowledgement rules as the TypeScript runtime (the verified transcript is the [walkthrough](/dispatch/walkthrough), which uses a TypeScript consumer for speed). The Spring side adds the transactional outbox ([outbox](/dispatch/operate/outbox)) and publishes the same counters as Micrometer meters.

## The tests of a service with Dispatch enabled

`pso dispatch:install` also prepares the service's own tests: it adds `com.pso:pso-dispatch-test` with **test scope** and sets, in `application-test.yml`:

```yaml title="src/main/resources/application-test.yml (added)"
pso:
  dispatch:
    provider: memory   # tests publish and consume in process (com.pso:pso-dispatch-test): no broker is needed
```

So when you switch Dispatch on the documented way (`pso.dispatch.enabled: true` in `application.yml`), every `@SpringBootTest` that uses the `test` profile (the generated tests do) still starts, publishes and runs its `@PsoEventHandler` methods without Redis, RabbitMQ or Kafka. A test can inject `MemoryAdapter` to look at what was published.

| Rule | Detail |
|---|---|
| Test only | the adapter exists only where `pso-dispatch-test` is on the classpath; the dependency has test scope, so it is not in the application artifact |
| Never in production | `pso.dispatch.provider=memory` with a production profile stops start-up; `pso security:validate` reports it outside `application-test.yml` (`SPR015`) |
| Not a broker | it proves nothing about delivery, ordering, redelivery after a crash or durability |
| Real broker tests | an integration test that must use the broker selects it itself: `@SpringBootTest(properties = "pso.dispatch.provider=redis")`, with the broker URL from the environment |

The Dispatch classes of a layered service live in `application/event/` (`events/` in the 0.1 layout); a test of them uses the same package.

```java title="src/test/java/com/pso/orders/application/event/OrdersPlacedBrokerTests.java (an integration test against the real broker)"
package com.pso.orders.application.event;

import com.pso.dispatch.PsoDispatch;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;

@SpringBootTest(properties = {"pso.dispatch.enabled=true", "pso.dispatch.provider=redis"})
@ActiveProfiles("test")
class OrdersPlacedBrokerTests {

    @Autowired PsoDispatch dispatch;

    @Test
    void publishesThroughRedis() {
        dispatch.publish("orders.placed", new OrdersPlacedEvent("o-1", "c-1", 12.5));
    }
}
```

## Common mistakes

- A handler that mixes a database write and a broker publish without the outbox ([decision](/concepts/choices/outbox-or-direct-publish)).
- Declaring the event in YAML but forgetting to install a provider starter.
- Treating `@PsoEventHandler` methods as request handlers: they run on consumer threads, without a request context or an authenticated user.

## Next steps

- [Walkthrough](/dispatch/walkthrough)
- [Outbox](/dispatch/operate/outbox)
