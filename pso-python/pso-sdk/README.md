# pso-sdk

The PSO Web Framework development kit for Python services, shared by [`pso-fastapi`](../pso-fastapi) and [`pso-django`](../pso-django).

It gives a Python service the same behaviour as every other PSO runtime (TypeScript, Java, C#, PHP), checked against the PSO contract cases
shared by every runtime:

| Module | What it does |
|---|---|
| `pso.settings` | the PSO environment contract (`PSO_SERVICE_NAME`, `PSO_JWT_*`, `PSO_DB_*`, `PSO_DISPATCH_*`, `PSO_UPSTREAM_*`, ...), validated at start-up |
| `pso.security` | bearer-token validation (asymmetric algorithms, exact issuer, audience, `exp`, `sub`, JWKS access policy) and the scope / role decision |
| `pso.problems` | RFC 9457 problems in the PSO format (`type`, `title`, `status`, `detail`, `instance`, `code`, `correlationId`, `errors`, `error`) |
| `pso.observability` | correlation id, W3C trace context, redacted JSON logs, Prometheus-format metrics |
| `pso.ratelimit` | token buckets and the trusted-proxy client address rule |
| `pso.http` | calls to other services by name, TLS / mutual TLS, propagation, PSO error kinds |
| `pso.dispatch` | PSO Dispatch: canonical envelope, signatures, schemas, retries, dead letters, idempotency; Redis Streams, RabbitMQ, Kafka |
| `pso.outbox` | the transactional outbox relay (`pso_outbox`) |

Install the broker client of the provider the workspace uses with an extra: `pso-sdk[redis]`, `pso-sdk[rabbitmq]` or `pso-sdk[kafka]`.
Generated services consume it through `pso-fastapi` or `pso-django` and lock the exact resolution in their own `uv.lock`.

License: Apache-2.0.
