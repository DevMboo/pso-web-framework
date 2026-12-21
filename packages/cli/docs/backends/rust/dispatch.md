---
title: Rust Dispatch
description: What a Rust service can do with PSO Dispatch in this version (declare its events and test their contracts) and what it cannot do yet (publish, consume, the transactional outbox).
order: 6
status: partial
keywords: [rust, dispatch, events, contract, outbox, experimental]
related: [dispatch/overview, dispatch/native-runtimes, backends/rust/testing, backends/rust/configuration]
---
> [!STATUS]
> **Not implemented:** publishing and consuming PSO Dispatch events, the transactional outbox and `pso make:dispatch-handler` in the experimental Rust runtime. A Rust service can declare its events and test their contracts.

[PSO Dispatch](/dispatch/overview) carries events between services with the same envelope in every runtime. A Rust service can already take part in the **design** of those events, but it cannot send or receive them yet.

## What works: declaring events

Every service has `dispatch/<service>.events.json`, empty at first. `pso make:dispatch-event` adds an event with its payload schema, as in every runtime:

```bash
pso make:dispatch-event catalog.product-created --service catalog
```

The declaration is what other services and `pso dispatch:graph` read. Writing it before the publisher exists lets a consumer in another runtime be built and tested against the contract.

## What works: contract tests

`pso make:test <event> --type contract` writes `tests/contract_<event>.rs`. It checks that the event is declared with a schema, and adds a pending scenario for the payload examples consumers rely on:

```bash
pso make:test catalog.product-created --service catalog --type contract
pso test --service catalog --type contract
```

The pending scenario is reported as incomplete until you write it ([Testing](/backends/rust/testing)).

## What is not implemented, and how it is refused

Nothing here pretends to work. Each of these stops with "not available in the experimental Rust runtime yet" before it changes anything:

| Attempt | Where it stops |
|---|---|
| `pso dispatch:install <provider> --service catalog` | the command, before it writes a file |
| `pso make:dispatch-handler <event> --service catalog` | the command, before it writes a file |
| `PSO_DISPATCH_ENABLED=true` in the service's environment | the service's start ([Configuration](/backends/rust/configuration)) |
| `pso dispatch:outbox` on a Rust service | the command reports that the service has no outbox |

## What to do instead

- **Publish from where the change is made.** When a product change must become an event, let the orchestrator or a service of another runtime that owns the related workflow publish it. Its outbox gives the delivery guarantee ([Outbox](/dispatch/operate/outbox)).
- **Consume in another runtime.** A consumer in Spring Boot, ASP.NET Core, Laravel, FastAPI or Django can call the Rust service's HTTP API when it needs the service's data.
- Keep the event declared in the Rust service if it owns the data. When Dispatch arrives in this runtime, the declaration and its contract tests are already in place.
