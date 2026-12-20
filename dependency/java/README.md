# PSO Java ecosystem

The Spring Boot SDK of PSO Web: starters and auto-configuration for PSO Web microservices (group `com.pso`, Java 21, Spring Boot 3.5.16).

The source tree carries the development version `0.3.0-SNAPSHOT`. A release never builds it as is: `node support/scripts/release-maven.mjs`
sets the release version (for example `0.3.0-rc.1`) on a temporary copy and refuses any SNAPSHOT artifact, so services always depend on a
fixed version.

| Module | Purpose |
|---|---|
| `pso-bom` | compatible versions of every artifact |
| `pso-spring-boot-autoconfigure` | typed `pso.*` configuration, service prefix, request limits, correlation, database and dispatch selection |
| `pso-spring-boot-starter` | what services depend on: autoconfigure + web + actuator + validation |
| `pso-security-spring-boot-starter` | JWT resource server, authorization rules, CORS, headers |
| `pso-http-spring-boot-starter` | `PsoHttpClient` |
| `pso-data-spring-boot-starter` | JPA, Flyway, PostgreSQL driver |
| `pso-storage-spring-boot-starter` | file storage behind one API: local filesystem, Amazon S3, Azure Blob Storage |
| `pso-ratelimit-redis-starter` | optional: one rate-limit budget shared between instances through Redis |
| `pso-observability-starter` | optional: OpenTelemetry traces (W3C propagation, including Dispatch envelopes) and metrics |
| `pso-dispatch-api` | provider-independent event contracts |
| `pso-dispatch-redis-starter`, `pso-dispatch-rabbitmq-starter`, `pso-dispatch-kafka-starter` | Dispatch on each broker, with publisher signatures and the transactional outbox |
| `pso-channels-spring-boot-starter` | publishing PSO Channels notifications |
| `pso-test` | PSO Testing for Spring Boot (test scope): local JWKS endpoint, token signer, structured assertions, test categories |
| `pso-dispatch-test` | an in-process Dispatch adapter for tests and the contract suite shared by every provider |
| `pso-integration-tests` | real Spring Boot applications exercising the starters over HTTP (not published) |

```bash
pso java:install          # or: ./mvnw install -DskipTests   (installs into ~/.m2)
./mvnw test               # the integration tests (clean first after changing annotation processors)
```

See the PSO documentation, section "Spring Boot", and [../README.md](../README.md) for the other runtimes.
