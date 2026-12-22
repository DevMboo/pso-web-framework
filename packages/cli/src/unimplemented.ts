/**
 * Commands from the specification that are not implemented yet. They fail loudly (exit 2) instead of pretending.
 * The documentation and the AI contexts read this list, so assistants are never told to use them.
 */
export const NOT_IMPLEMENTED: readonly string[] = [];

/**
 * Every capability that is missing in this version, with the one documentation page it belongs to. That page, and only that page,
 * carries `status: partial` and names the capability in its status note ("Not implemented:"); every other page mentions it in passing.
 * The rule is "Page status" in support/docs/documentation-authoring.md; packages/cli/test/docs-status.test.ts keeps the pages and this list
 * in step. When a capability is implemented, it leaves this list and its page returns to `implemented` in the same change.
 */
export const MISSING_CAPABILITIES: ReadonlyArray<{ capability: string; page: string }> = [
  { capability: "Rust (experimental): PSO Dispatch over Kafka, and the producer and consumer spans of Dispatch (Redis Streams, RabbitMQ, the transactional outbox and make:dispatch-handler work)", page: "backends/rust/dispatch" },
  { capability: "Rust (experimental): calling other services (PSO_UPSTREAM_*, the service client, make:client, retries, the circuit breaker, service credentials)", page: "backends/rust/http-client" },
  { capability: "Rust (experimental): token revocation lists, RFC 7662 token introspection and the ES512 algorithm", page: "backends/rust/security" },
  { capability: "Rust (experimental): pso test --coverage and --watch", page: "backends/rust/testing" },
];

/**
 * Capabilities that do not exist in this version. Used verbatim by the documentation and the AI contexts, so an assistant is never
 * told to rely on them. Every entry is checked against the sources by packages/cli/test/docs-parity.test.ts: a capability that was
 * implemented since must leave this list (orchestrator DTO validation, OpenTelemetry export, the Redis rate limiter, service
 * identity and the observability starter were listed here long after they existed).
 */
export const UNSUPPORTED_CAPABILITIES: readonly string[] = [
  "Exactly-once event delivery (dispatch is at-least-once) and a TypeScript transactional outbox (both by design). Redis Streams, RabbitMQ and Kafka dispatch, retries, broker-side delayed redelivery (opt-in), dead letters, consumer lag and dead-letter depth (orchestrator diagnostics, Studio, metrics), idempotency, publisher authentication, producer and consumer spans in every runtime, trace context inside the envelope and the transactional outbox of Spring Boot, ASP.NET Core, Laravel, FastAPI and Django, with replay of failed rows, ARE implemented.",
  "Circuit-breaker state shared between replicas (each process has its own, by design). Bounded retries, an opt-in per-upstream circuit breaker and typed clients generated from a service contract (`pso make:client`) ARE implemented in every runtime. CORS handling in the orchestrator (by design: every shell reaches it on the same origin; every backend service has CORS: Spring Boot's policy, PSO_CORS_ALLOWED_ORIGINS in the native kits). OAuth client credentials and RFC 8693 token exchange for upstream calls ARE implemented in the orchestrator, Spring Boot and the native SDKs (opt-in per upstream). Token revocation lists and RFC 7662 token introspection ARE implemented in the orchestrator, Spring Boot and the native SDKs (opt-in; a Redis revocation set in the orchestrator only).",
  "Automatic distributed transactions, sagas or a workflow engine: an orchestrator action that composes several services (UpstreamClient) coordinates calls and nothing more.",
  "Applying a deployment to ECS, Container Apps or Cloud Run (by design: PSO deploys to infrastructure you operate, a Linux server over SSH or a Kubernetes cluster, and calls no proprietary cloud API): `pso deploy:init` and `pso deploy:validate` generate and check those descriptors. Kubernetes, including managed clusters such as EKS, AKS and GKE, IS a connection provider (`pso connection:add --provider kubernetes`, signed releases, server-side apply, rollout wait and rollback).",
  "Connection providers for proprietary cloud APIs (AWS, Azure, Google Cloud) do not exist by design: the providers are SSH to a Linux server and Kubernetes, and PSO provisions no cloud resources and spends no money. Cloud Lifecycle and Operations is exercised against disposable Linux containers over real SSH by the test suites, and was validated once by the project owner on an external cloud virtual machine (Ubuntu 24.04, systemd user units behind nginx, reached over SSH); public HTTPS access through that provider's network filtering was not verified.",
  "In Cloud Lifecycle and Operations: system-scope systemd units (the systemd driver uses the deploy user's own manager), resource limits on services, automatic TLS certificates and DNS or hosts-file changes, and a vulnerability database of its own (the Java dependency scan runs OSV-Scanner when it is installed on the server or build host, and reports `unavailable` otherwise). Release-signature verification, the systemd driver and static frontend deployment ARE implemented.",
  "Published packages: nothing is published to npm or Maven Central. The CLI is installed from a signed .psopkg release package (`pso setup`) or a source checkout; the com.pso Java artifacts come from `pso java:install` (a source checkout), from a file repository built by support/scripts/release-maven.mjs, or from `pso docker:init --vendor` for image builds.",
  "A production identity provider: `pso idp:dev` is a development tool (synthetic identities, a key generated on the developer's machine) and refuses to run in production.",
];
