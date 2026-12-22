---
title: Rust calls to other services
description: A Rust service receives calls from the orchestrator and from other services, but cannot call another service in this version. What is refused, and how to compose services without it.
order: 5
status: partial
keywords: [rust, http client, upstream, PSO_UPSTREAM, make:client, service to service, experimental]
related: [backends/service-to-service, backends/service-contracts, backends/rust/security, backends/rust/configuration]
---
> [!STATUS]
> **Not implemented:** calling another service from the experimental Rust runtime: the service client, `PSO_UPSTREAM_*`, typed clients (`pso make:client`), retries, the circuit breaker and service credentials (`PSO_OAUTH_TOKEN_URI`).

In every other runtime, a service reaches another one by name through `PSO_UPSTREAM_<NAME>`, with mutual TLS, bounded retries, an optional circuit breaker and a typed client generated from the other service's contract ([Service to service](/backends/service-to-service)). The Rust runtime does not have that client yet.

## What works: being called

A Rust service is a full participant on the receiving side:

- The orchestrator forwards public routes to it by name, and other services call it through their own `PSO_UPSTREAM_CATALOG`.
- It checks every caller's token against its own access rules ([Security](/backends/rust/security)).
- With `PSO_TLS_CLIENT_AUTH=require`, it accepts only callers that present a certificate of the workspace's authority (mutual TLS).

## What is not implemented, and how it is refused

| Attempt | What happens |
|---|---|
| `PSO_UPSTREAM_BILLING=https://billing:8443` in the service's environment | the start stops: "calling other services (PSO_UPSTREAM_*) is not available in the experimental Rust runtime yet" |
| `PSO_OAUTH_TOKEN_URI` | the start stops, with the same message for service credentials |
| `pso make:client billing --service catalog` | the command stops before writing anything: "make:client is not available in the experimental Rust runtime yet (it has no service-to-service client)" |

A `calls` entry for a Rust service in `pso.infra.json` is refused by the infrastructure engine, before anything is generated: `pso infra:plan`, `pso infra:validate` and `pso infra:apply` stop with `PSO_INFRA_CALLS` (`service "ledger" cannot call "catalog" directly: the PSO for Rust runtime has no client for calling other services yet`). A Rust service can still be the target of another service's `calls`.

## What to do instead

- **Compose in the orchestrator.** An orchestrator action that needs the catalog and billing calls both ([Orchestrator clients](/orchestrator/connections/upstream-clients)).
- **Let the other service call the Rust one.** When billing needs product data, billing calls catalog, not the other way round.
- **Share through events**: the Rust service publishes and consumes them over Redis Streams, RabbitMQ or Kafka ([Dispatch](/backends/rust/dispatch)).

Do not add a general-purpose HTTP crate to make the call yourself. It would bypass the SSRF rules, the workspace's mutual TLS, the correlation id and the problem mapping that the PSO client applies in every other runtime.
