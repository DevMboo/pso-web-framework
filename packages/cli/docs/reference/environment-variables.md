---
title: Environment variables and naming rules
description: Every environment variable PSO reads, the canonical configuration key behind it, and the naming rules that keep configuration consistent.
order: 7
status: implemented
keywords: [environment, variables, PSO_CFG, configuration, naming, MAX_BODY_BYTES, PSO_JWT_ISSUER, PSO_HOME]
related: [concepts/configuration, operations/local/environment-configuration, security/protection/rate-limiting]
---
## Naming rules

1. **Configuration keys** are camelCase paths in `pso.config.json` (`http.limits.maxBodyBytes`). The path is the canonical name.
2. **Any key can be set from the environment** as `PSO_CFG_<path with __ between segments>`, for example `PSO_CFG_http__limits__maxBodyBytes=2097152`.
3. **Product variables** are `PSO_<AREA>_<NAME>` in UPPER_SNAKE_CASE (`PSO_JWT_ISSUER`, `PSO_OTEL_TRACES`).
4. **Standard names are kept as they are** where an ecosystem defines them: `PORT`, `HOST`, `NODE_ENV`, `OTEL_*`.
5. **Short legacy names** (`MAX_BODY_BYTES`, `UPSTREAM_TIMEOUT_MS`, ...) are still read for compatibility. Each maps to a canonical key; new documentation and generated files use the canonical key. If both are set, the precedence in [configuration](/concepts/configuration) applies.
6. Secrets are never values in files: use `${env:NAME}` references.

## Node orchestrator and CLI

| Variable | Canonical key / purpose |
|---|---|
| `PORT`, `HOST` | listen port and address (the generated container descriptors set `HOST=0.0.0.0`) |
| `NODE_ENV`, `PSO_ENV` | environment name; `production` refuses unsafe settings |
| `PSO_WORKSPACE` | path of `pso.workspace.json` for a service started outside the workspace |
| `PSO_SERVICE` | name of the service this process is (set by `pso dev`) |
| `PSO_TOOLCHAIN` | 0.3.0: how the CLI runs the tools of a native runtime (.NET, PHP/Composer, Python/uv): `auto` (default: the installed tool when it is new enough, else the pinned toolchain image), `native` or `docker`. Same as `--toolchain`; PSO never installs a language runtime |
| `PSO_TEST_HISTORY` | 0.3.0: how many recorded runs of `pso test` the workspace keeps in `.infra/work/testing/runs` (default 50; the oldest are deleted first). Studio's Testing Center reads the same history |
| `PSO_TESTING_FORBIDDEN` | 0.3.0: `1` makes every PSO test utility that issues identities (`TestIssuer`, `PsoTestJwt`) refuse to start, in every language; they already refuse when `PSO_ENV` (or the runtime's own environment variable) is `production`. A guard for shared machines and images |
| `PSO_SDK_DIR` | 0.3.0: a directory holding the PSO development kit (`kit.json` with the `dotnet/nuget`, `php/composer` and `python/wheels` directories, or the former `manifest.json` layout) to use instead of the one shipped with the CLI; generated native services vendor their PSO packages from it |
| `PSO_HTTP_TLS_CERT_FILE`, `PSO_HTTP_TLS_KEY_FILE` | 0.2.0: the orchestrator terminates TLS itself with these PEM files (set together; the generated container topology uses them behind the edge) ([security model](/operations/engine/security-and-certificates)) |
| `PSO_SECRET_FILES`, `PSO_SECRETS_DIR` | 0.2.0-rc.7: names of variables to read from secret files at start-up (`<PSO_SECRETS_DIR>/<NAME>`, default `/run/secrets`), before any configuration is read; a variable already set is kept, a missing or empty file stops the start-up. The generated container topology sets it for the secrets of a Node service ([contract](/operations/engine/contract)) |
| `PSO_HTTP_TLS_CLIENT_CA_FILE` | 0.2.0: with inbound TLS, also require a client certificate issued by this authority (mutual TLS) |
| `PSO_JWT_JWKS_TRUSTED_HOSTS` | a JWKS host that differs from the issuer's host, bound to it explicitly (the generated topology fetches keys from the identity provider's internal name) |
| `PSO_INFRA_ENV` | the infrastructure environment the `infra:*`, `docker:*` and `dev` commands use when `--env` is absent ([contract](/operations/engine/contract)) |
| `PSO_NO_CACHE` | `1` (or `true`) makes every command parse every source file again, without reading or writing the incremental discovery cache in `.infra/work/cache/discovery.json` (`pso validate --no-cache` does the same for one run) ([incremental discovery](/reference/extending)) |
| `PSO_PLUGIN_NAME`, `PSO_PLUGIN_VERSION`, `PSO_PLUGIN_ROOT`, `PSO_PLUGIN_COMMAND`, `PSO_PLUGIN_ARGS`, `PSO_WORKSPACE_ROOT`, `PSO_CLI_VERSION` | set by the CLI, only in the environment of a plugin command it starts (`pso <plugin>:<command>`): the plugin, its folder, the command and its parsed arguments as JSON, the workspace and the CLI version. Never read by PSO itself ([plugin commands](/reference/extending)) |
| `PSO_SECRET_<NAME>` | the value of the declared secret `<name>` for an environment whose secret provider is `env` (never written by PSO) |
| `PSO_HOME` | installation root for `setup`, `integrity`, `repair`, `update`, `uninstall` (when not given, an installed `pso` uses the installation it runs from) |
| `PSO_LAUNCHED_FROM` | set by the launcher of an installed distribution (`bin/pso-launch.mjs`) to its own installation root; used by the maintenance commands after `--root` and `PSO_HOME`. Not meant to be set by hand |
| `PSO_RECIPIENT_HOME` | directory of your recipient identity (the key that opens encrypted releases). Default `%LOCALAPPDATA%\PSO\recipient` on Windows, `~/.pso/recipient` elsewhere. It holds your public key, the pinned signer fingerprints and your private key **protected** (Windows DPAPI for your account, or a passphrase); see [Recipient keys](/operations/releases/distribution-and-installation) |
| `PSO_RECIPIENT_PASSPHRASE` | the passphrase of a passphrase-protected recipient identity, for non-interactive use (never put it in a file you keep) |
| `PSO_ORCHESTRATOR_URL` | frontend development: where the dev servers proxy `/api` (default `http://localhost:<orchestrator port of the workspace>`); read by `pso frontend:dev` and the generated rspack configuration; never used by a production build ([frontend](/frontend/getting-started)) |
| `PSO_BASE_PATH`, `PSO_FRONTEND_MODE`, `PSO_ALLOW_DEV_TOKEN` | frontend build: the base path the shell is served under, `production` for a production build, and `1` to build a validation shell that accepts a pasted development token (shows a warning banner); set by `pso frontend:build` ([releases](/frontend/ship/releases)) |
| `PSO_MEI_STANDALONE`, `PSO_FEI_PORT` | frontend development: `1` starts a microfrontend with the development host adapter; the shell's port, used to allow only that origin in a microfrontend dev server; set by `pso frontend:dev` |
| `PSO_KUBECTL` | the kubectl executable a [Kubernetes connection](/operations/servers/kubernetes) uses (default: `kubectl` on `PATH`; version 1.27 or newer). PSO passes it the connection's context, namespace and kubeconfig file, and never reads the kubeconfig itself |
| `PSO_CLOUD_HOME` | local state of Cloud Lifecycle and Operations on the machine running the CLI or Studio: connections, pinned SSH host keys, local audit (default `~/.pso-cloud`; `PSO_HOME` is the installation root and is not used for this) ([credentials](/operations/servers/credentials-and-security)) |
| `PSO_CREDENTIAL_PROVIDER`, `PSO_CREDENTIAL_PASSPHRASE`, `PSO_CREDENTIAL_KEYFILE` | choose the credential store explicitly (`encrypted-file`) and give it its key. Without a native store and without these, PSO refuses to store secrets: there is no plain-text fallback ([credentials](/operations/servers/credentials-and-security)) |
| `PSO_AGENT_HOME`, `PSO_AGENT_ENTRY` | on the server: where the runtime agent keeps its identity, state and releases (default `~/.pso-agent`), and the agent file its detached deployment workers run again ([the agent](/operations/servers/agent-and-enrollment)) |
| `PSO_OSV_SCANNER` | on the server or build host: the OSV-Scanner executable for the optional Java dependency scan, when it is not on `PATH` ([security](/operations/releases/release-signing)) |
| `PSO_NGINX_BIN` | on the server: the nginx binary, when it is not in a standard location ([nginx](/operations/servers/nginx-and-existing-infrastructure)) |
| `PSO_SSH_SECRET` | internal: set only in the environment of the one `ssh` child process PSO starts for a password or key passphrase, and read by its one-process askpass helper. Never set it yourself, and never put a secret in a command line ([credentials](/operations/servers/credentials-and-security)) |
| `PSO_ENVIRONMENT`, `PSO_APP`, `PSO_RELEASE`, `PSO_SLOT`, `PSO_SLOT_TOKEN`, `PSO_SERVICE_<NAME>_URL` | set by the agent on services it deploys: the environment and application, the release and slot, the random identity token that proves a process is the one PSO started, and the stable loopback address of each service of the deployment ([deploy a release](/operations/servers/deploy-a-release)) |
| `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI`, `PSO_JWT_PUBLIC_KEY_FILE`, `PSO_JWT_ALGORITHMS` | `security.authentication.issuer`, `.audience`, `.jwks.uri`, `.publicKey.file`, `.algorithms` ([authentication](/security/authentication)) |
| `PSO_JWT_JWKS_PRIVATE_HOSTS`, `PSO_JWT_JWKS_CA_FILE` | an identity provider on a private network or with a private certificate authority ([authentication](/security/authentication#an-identity-provider-on-a-private-network)) |
| `PSO_JWT_JWKS_TIMEOUT_MS`, `PSO_JWT_JWKS_CONNECT_TIMEOUT_MS`, `PSO_JWT_JWKS_INIT_DEADLINE_MS` | the bounds of the start-up key load ([authentication](/security/authentication#loading-the-keys-at-start-up)) |
| `PSO_JWT_REVOCATION_FILE`, `PSO_JWT_REVOCATION_RELOAD_SECONDS` | `security.authentication.revocation.file`, `.reloadSeconds`: the revocation list (a JSON file you control, reloaded when it changes). The .NET, PHP, Python and Rust SDKs read the same two variables ([authentication](/security/authentication#revocation-list)) |
| `PSO_JWT_REVOCATION_REDIS_URL`, `PSO_JWT_REVOCATION_REDIS_KEY`, `PSO_JWT_REVOCATION_ON_FAILURE` | `security.authentication.revocation.redisUrl`, `.redisKey` (default `pso:revoked:jti`), `.onFailure` (`closed` or `open`): a revocation set shared by several orchestrator instances in Redis (orchestrator only) |
| `PSO_JWT_INTROSPECTION_URI`, `PSO_JWT_INTROSPECTION_CLIENT_ID` | `security.authentication.introspection.uri`, `.clientId`: RFC 7662 token introspection after local validation (https only; [authentication](/security/authentication#token-introspection-rfc-7662)) |
| `PSO_JWT_INTROSPECTION_CLIENT_SECRET`, `PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE` | the client secret (the value itself, environment only) or a file that holds it. Set exactly one; a configuration file may only reference the secret with `${env:NAME}` |
| `PSO_JWT_INTROSPECTION_TIMEOUT_MS`, `PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS`, `PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS`, `PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES` | `.timeoutMs` (2000), `.cacheTtlSeconds` (60), `.negativeCacheTtlSeconds` (300), `.cacheMaxEntries` (10000). A cached answer never outlives the token's `exp` |
| `PSO_JWT_INTROSPECTION_ON_FAILURE`, `PSO_JWT_INTROSPECTION_CA_FILE`, `PSO_JWT_INTROSPECTION_PRIVATE_HOSTS` | `.onFailure` (`closed` by default, or `open`), `.caFile`, `.privateHosts`. The .NET, PHP, Python and Rust SDKs read all the `PSO_JWT_INTROSPECTION_*` variables too |
| `PSO_TLS_DIR` | read by the generated `docker-compose.yml`: the directory with the TLS material of the stack, default `./tls` ([Docker](/operations/containers/docker)) |
| `PSO_FORWARD_CREDENTIALS` | `none` stops forwarding bearer tokens to upstreams (`security.propagation.forward`) |
| `PSO_DIAGNOSTICS_TOKEN` | enables `/_pso/telemetry` (at least 32 characters) |
| `PSO_OTEL_TRACES`, `PSO_OTEL_EXPORT_INTERVAL_MS`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_SERVICE_NAME` | OpenTelemetry export; off unless an endpoint is set |
| `PSO_OTEL_LOGS` | `true` also exports the log lines over OTLP (`/v1/logs`), redacted like the printed ones; off by default, needs the endpoint; any other value than `true`/`false` stops start-up. Same name in Spring and the native SDKs ([Runtime telemetry](/operations/observability/observability#opentelemetry-logs-opt-in)) |
| `PSO_LOG_LEVEL`, `PSO_LOG_FORMAT`, `PSO_LOG_COLOR`, `NO_COLOR`, `FORCE_COLOR` | `logging.level`, `logging.format`, `logging.color`; see [logging](/operations/observability/logging) |
| `PSO_LOG_ERROR_DETAILS` | `logging.errorDetails`: `true` logs the message and the stack of an unexpected error (development diagnostics). Off by default, set by `pso dev`, never honoured in production ([logging](/operations/observability/logging#unexpected-errors)) |
| `PSO_UPSTREAM_<NAME>` | `host:port` of the upstream service `<name>` when the orchestrator runs without the workspace file (containers). `<NAME>` is the service name in upper case with `-` written as `_` |
| `PSO_UPSTREAM_<NAME>_PREFIX` | the endpoint prefix of that service (its `pso.service.prefix`, for example `/users`). **Required with `PSO_UPSTREAM_<NAME>` whenever the service has a prefix**: the workspace file is not there to supply it, and without it every forwarded path misses the prefix and the service answers 404. `pso docker:init` writes it |
| `PSO_UPSTREAM_<NAME>_TLS`, `_TLS_CA_FILE`, `_TLS_CERT_FILE`, `_TLS_KEY_FILE`, `_TLS_KEY_PASSPHRASE`, `_TLS_SERVER_NAME` | TLS and mutual TLS to that upstream (`http.upstreams.<name>.tls.*`; the passphrase is environment only) ([TLS and mTLS](/security/transport/tls-and-mtls)) |
| `PSO_UPSTREAM_<NAME>_FORWARD`, `_AUDIENCE`, `_ALLOW_PLAINTEXT` | whether the caller's bearer token is forwarded to that upstream, the audience it must carry, and the explicit permission to reach it over plain HTTP in production ([upstream clients](/orchestrator/connections/upstream-clients)) |
| `PSO_UPSTREAM_<NAME>_AUTH`, `_AUTH_SCOPE`, `_AUTH_AUDIENCE`, `_AUTH_RESOURCE` | service credentials for that upstream (`http.upstreams.<name>.auth.*`): `client-credentials` (the orchestrator's own token, RFC 6749 §4.4) or `token-exchange` (the caller's token exchanged for one meant for that upstream, RFC 8693), and the `scope`, `audience` and `resource` requested. The .NET, PHP and Python SDKs read the same names ([service identity](/security/transport/service-identity#service-credentials-client-credentials-and-token-exchange)) |
| `PSO_UPSTREAM_<NAME>_RETRY_MAX_ATTEMPTS`, `_RETRY_BACKOFF_MS`, `_RETRY_MAX_BACKOFF_MS`, `_RETRY_NON_IDEMPOTENT` | retries of the calls to that upstream (`http.upstreams.<name>.retry.*`): total attempts 1 to 5 (default 2; 1 disables retries), base and cap of the exponential backoff with full jitter (defaults 100 and 2000 ms), and whether a POST or PATCH carrying an `Idempotency-Key` may be retried (default false). Only connection failures, timeouts and 502/503/504 answers are retried, within the call's deadline. The .NET, PHP and Python SDKs read the same names ([upstream clients](/orchestrator/connections/upstream-clients#retries-and-circuit-breaker)) |
| `PSO_UPSTREAM_<NAME>_CIRCUIT_BREAKER`, `_CIRCUIT_FAILURE_THRESHOLD`, `_CIRCUIT_OPEN_MS`, `_CIRCUIT_HALF_OPEN_PROBES` | the circuit breaker of that upstream (`http.upstreams.<name>.circuitBreaker.*`; off unless `true`): consecutive failures that open it (default 5), how long it stays open (default 30000 ms) and how many probes may run at once when half-open (default 1). While it is open, calls fail at once with `503 upstream_unavailable` and `Retry-After`. Same names in the .NET, PHP and Python SDKs; an invalid value stops start-up |
| `PSO_OAUTH_TOKEN_URI`, `PSO_OAUTH_CLIENT_ID` | `security.oauthClient.uri`, `.clientId`: the token endpoint and client id the service authenticates with to obtain those tokens (https; http only to loopback outside production; no credentials in the URL) |
| `PSO_OAUTH_CLIENT_SECRET`, `PSO_OAUTH_CLIENT_SECRET_FILE` | the client secret (the value itself, environment only) or a file that holds it. Set exactly one; a configuration file may only reference the secret with `${env:NAME}` |
| `PSO_OAUTH_AUTH_METHOD`, `PSO_OAUTH_TIMEOUT_MS`, `PSO_OAUTH_REFRESH_SKEW_SECONDS`, `PSO_OAUTH_CACHE_MAX_ENTRIES`, `PSO_OAUTH_CA_FILE`, `PSO_OAUTH_PRIVATE_HOSTS` | `.authMethod` (`client_secret_basic` by default, or `client_secret_post`), `.timeoutMs` (3000), `.refreshSkewSeconds` (30: a cached token is renewed this long before it expires), `.cacheMaxEntries` (1000), `.caFile` (a private certificate authority), `.privateHosts` (exact `host:port` approval of a token endpoint on a private network) |
| `PSO_CONFIG_STRICT` | `true` makes an unknown configuration key an error (CI); `false` keeps warnings even in production; unset: strict exactly in `production` ([configuration](/concepts/configuration)) |
| `PSO_READINESS_OPTIONAL`, `PSO_READINESS_INTERVAL_MS`, `PSO_READINESS_TIMEOUT_MS` | `http.readiness.optional` (dependencies that do not fail readiness: `dispatch`, `channels`, `rateLimit`), `http.readiness.intervalMs`, `http.readiness.timeoutMs` ([health](/operations/observability/health-and-observability)) |
| `PSO_SHUTDOWN_GRACE_MS` | `http.shutdown.graceMs`: how long requests already running may take to finish after shutdown starts (default 5000, 0 to 300000; [runtime lifecycle](/concepts/runtime-lifecycle)) |
| `PSO_SHUTDOWN_CLEANUP_MS` | `http.shutdown.cleanupMs`: how long releasing Channels, Dispatch and the other dependents may take after that (default 10000, 1000 to 120000). The generated `main.ts` ends the process with exit code 1 once grace + cleanup + 1 s have passed |
| `PSO_DISPATCH_ENABLED` | `dispatch.enabled` |
| `PSO_DISPATCH_BACKLOG_INTERVAL`, `PSO_DISPATCH_BACKLOG_TIMEOUT` | `dispatch.observability.backlogInterval` (default `15s`, `0s` = off) and `backlogTimeout` (default `2s`, or the interval when shorter): how often consumer lag and dead-letter depth are read from the broker and the deadline of one question (Spring: `pso.dispatch.observability.backlog-interval` / `backlog-timeout`; same variables in the native SDKs) |
| `PSO_DISPATCH_TRUST_MODE` | `dispatch.trust.mode`: `off`, `permissive` or `required` ([publisher authentication](/dispatch/operate/security-and-observability)) |
| `PSO_DISPATCH_ALLOW_UNAUTHENTICATED` | **insecure, legacy migration only.** Exactly `true` lets a production service start with `dispatch.trust.mode` `off`; reported at every start; grants nothing to consumers that require a verified publisher (Spring: `pso.dispatch.allow-unauthenticated`) |
| `PSO_DISPATCH_SIGNING_KEY` | this service's Dispatch signing key (at least 32 characters; environment only) |
| `PSO_DISPATCH_TRUST_KEY_<SERVICE>` | the key of a publisher this service verifies (`users-service` is `PSO_DISPATCH_TRUST_KEY_USERS_SERVICE`; comma separated while rotating; environment only) |
| `PSO_DISPATCH_IDEMPOTENCY_STORE`, `PSO_DISPATCH_IDEMPOTENCY_REDIS_URL` | `dispatch.idempotency.store` (`auto`, `memory`, `redis`) and `dispatch.idempotency.redisUrl` ([reliability](/dispatch/operate/reliability)) |
| `PSO_DISPATCH_PUBLISH_TIMEOUT` | `dispatch.publishTimeout` (default `5s`, `0s` = no limit): how long an orchestrator waits for the broker when it publishes an event; in a Spring service it sets `pso.dispatch.publish-timeout`, where `0s` means 30 seconds ([reliability](/dispatch/operate/reliability#when-the-broker-does-not-answer)) |
| `PSO_DISPATCH_RETRY_MODE`, `PSO_DISPATCH_RETRY_DELAYS` | `dispatch.retry.mode` (`inline` or `delayed`) and `dispatch.retry.delays` (`5s,30s,5m`): broker-side delayed redelivery, the same variables in the native runtimes ([reliability](/dispatch/operate/reliability)) |
| `PSO_DIST_SIGNING_KEY_FILE` | path to the Ed25519 private key `pso dist pack` signs with (never the key itself) |
| `PSO_DIST_TRUST` | comma separated public keys trusted by `pso dist verify` |
| `PSO_NO_BROWSER` | any value stops `pso studio` from opening a browser |

## Channels

| Variable | Key | Meaning |
|---|---|---|
| `PSO_CHANNELS_ENABLED`, `PSO_CHANNELS_PATH`, `PSO_CHANNELS_ALLOWED_ORIGINS`, `PSO_CHANNELS_ALLOW_ANONYMOUS` | `channels.*` | endpoint and origin policy ([Channels](/orchestrator/connections/channels)) |
| `PSO_CHANNELS_AUTH_TIMEOUT_MS`, `PSO_CHANNELS_HEARTBEAT_MS`, `PSO_CHANNELS_IDLE_TIMEOUT_MS` | `channels.*` | authentication deadline and liveness |
| `PSO_CHANNELS_MAX_CONNECTIONS`, `PSO_CHANNELS_MAX_SUBSCRIPTIONS`, `PSO_CHANNELS_MAX_MESSAGE_BYTES`, `PSO_CHANNELS_RATE_PER_SECOND`, `PSO_CHANNELS_BURST`, `PSO_CHANNELS_MAX_BUFFERED_BYTES` | `channels.*` | limits |
| `PSO_CHANNELS_BUS`, `PSO_CHANNELS_REDIS_URL`, `PSO_CHANNELS_REDIS_PREFIX`, `PSO_CHANNELS_ACK_SINGLE_INSTANCE` | `channels.bus`, `channels.redisUrl`, `channels.redisPrefix` | local or Redis fan-out; the acknowledgement lets production run the local bus with exactly one instance |
| `PSO_CHANNELS_BUS_SECRET`, `PSO_CHANNELS_BUS_SECRET_PREVIOUS` | environment only | shared secret of the orchestrator instances (at least 32 characters): bus messages are signed and an instance delivers only messages with a valid signature; the previous secret(s) are still accepted while rotating |
| `PSO_CHANNELS_BUS_ACCEPT_UNSIGNED` | `channels.busAcceptUnsigned` | **migration only**, needs the secret: this instance signs but still delivers unsigned bus messages (each one counted and logged) while other instances get the secret. The bus is not authenticated until it is removed |
| `PSO_CHANNELS_BUS_ALLOW_UNAUTHENTICATED` | environment only | **insecure, legacy only.** Exactly `true` lets production start a Redis bus without `PSO_CHANNELS_BUS_SECRET`; reported at every start |
| `PSO_CHANNELS_BRIDGE_ALLOW_UNVERIFIED` | environment only | **insecure, legacy only.** Exactly `true` lets the Dispatch bridge authorize a channel publication on the envelope's claimed `source` in production (without it an unverified publisher is refused) |
| `PSO_CHANNELS_TRUSTED_SOURCES` | `channels.trustedSources` | extra service names accepted as the source of a bus event, besides this service and each channel's publishers |

## HTTP limits (legacy name, canonical key)

| Variable | Key |
|---|---|
| `MAX_BODY_BYTES` | `http.limits.maxBodyBytes` |
| `MAX_HEADER_BYTES` | `http.limits.maxHeaderBytes` |
| `MAX_UPSTREAM_RESPONSE_BYTES` | `http.limits.maxUpstreamResponseBytes` |
| `MAX_CONCURRENT_REQUESTS` | `http.limits.maxConcurrentRequests` |
| `MAX_UPLOAD_BYTES` | `http.limits.maxUploadBytes` |
| `MAX_MULTIPART_PARTS` | `http.limits.maxMultipartParts` |
| `MAX_CONCURRENT_UPLOADS` | `http.limits.maxConcurrentUploads` |
| `MAX_CONNECTIONS` | `http.limits.maxConnections` |
| `REQUEST_TIMEOUT_MS` | `http.limits.requestTimeoutMs` |
| `HEADERS_TIMEOUT_MS` | `http.limits.headersTimeoutMs` |
| `KEEP_ALIVE_TIMEOUT_MS` | `http.limits.keepAliveTimeoutMs` |
| `UPSTREAM_TIMEOUT_MS` | `http.limits.upstreamTimeoutMs` |
| `UPSTREAM_RESPONSE_TIMEOUT_MS` | `http.limits.upstreamResponseTimeoutMs` |

## Spring Boot services

Spring settings are `pso.*` properties; these placeholders in the generated `application.yml` read the environment:

| Variable | Property |
|---|---|
| `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI`, `PSO_JWT_ALGORITHMS` | `pso.security.jwt.*` |
| `PSO_RATE_LIMIT_PER_MINUTE` | `pso.limits.requests.per-minute` |
| `PSO_JWT_JWKS_PRIVATE_HOSTS`, `PSO_JWT_JWKS_CA_FILE` | `pso.security.jwt.private-hosts`, `pso.security.jwt.ca-file`: an identity provider on a private network, or with a private certificate authority. The same two variables configure the orchestrator ([Spring security](/backends/spring/security-and-cors)) |
| `PSO_CORS_ENABLED`, `PSO_CORS_ORIGINS` | `pso.security.cors.enabled`, `pso.security.cors.allowed-origins` |
| `PSO_SECURITY_JWT_INTROSPECTION_<NAME>`, `PSO_SECURITY_JWT_REVOCATION_<NAME>` | not in the generated `application.yml`: Spring binds `pso.security.jwt.introspection.*` and `pso.security.jwt.revocation.file` from these names by itself (for example PSO_SECURITY_JWT_INTROSPECTION_URI and PSO_SECURITY_JWT_REVOCATION_FILE). Put the client secret in YAML only as `${PSO_JWT_INTROSPECTION_CLIENT_SECRET}` ([Spring security](/backends/spring/security-and-cors#revocation-and-introspection)) |
| `PSO_SERVICE_PREFIX` | `pso.service.prefix` |
| `PSO_LOG_LEVEL`, `PSO_LOG_COLOR` | root log level; `spring.output.ansi.enabled` (`detect`, `always`, `never`) |
| `PSO_LOG_ERROR_DETAILS` | `pso.observability.error-details`: `true` logs the message and the stack trace of an unexpected exception. Off by default, set by `pso dev`, ignored with a production profile |
| `LOGGING_STRUCTURED_FORMAT_CONSOLE` | structured log format of the prod/staging profiles (`ecs`, `logstash`, `gelf`) |
| `DB_URL`, `DB_USER`, `DB_PASSWORD`, `DB_POOL_SIZE`, `DB_POOL_MIN_IDLE` | PostgreSQL connection and pool; see [PostgreSQL CRUD](/backends/spring/postgresql-crud) |
| `PSO_TRACING_SAMPLING`, `PSO_OTEL_EXPORT_INTERVAL_MS` | `management.tracing.sampling.probability`, metric export interval |

## Docker Compose (generated deployment)

Read by the generated `docker-compose.yml`, from `.env` next to it (not by the applications):

| Variable | Purpose |
|---|---|
| `PSO_TLS_DIR` | the directory with the TLS material of the stack (default `./tls`) |
| `PSO_CONTAINER_USER` | the user the containers run as (`uid:gid`). Linux: the keys in `./tls` are readable by their owner only, so set it to that owner: `PSO_CONTAINER_USER=$(id -u):$(id -g)`. Windows and macOS (Docker Desktop): leave it unset |
| `PSO_STOP_GRACE_PERIOD` | how long Docker waits after SIGTERM; keep it longer than `PSO_SHUTDOWN_GRACE_MS` + 11 s |

## Development environment files

`pso dev` starts every project with its own environment, and the static commands (`pso security:check`, `pso security:validate`, `pso lint`) read the same sources. Lowest to highest priority:

| Source | Scope |
|---|---|
| `<workspace>/.env.<environment>` (for example `.env.development`) | every project of the workspace |
| `<project>/.env` | that project only |
| `<project>/.env.<environment>` | that project, that environment |
| the environment `pso dev` runs in | explicit: it always wins over files |
| `PORT`, `HOST`, `PSO_WORKSPACE`, `PSO_SERVICE`; for ASP.NET Core, Laravel, FastAPI and Django also `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX` | set by `pso dev` from `pso.workspace.json`; a file cannot change them |

`<environment>` is `PSO_ENV` (default `development`). `<workspace>/.env` is **not** read: that file belongs to Docker Compose. For `production` no file is read at all.

`pso dev` starts no database for an ASP.NET Core, Laravel, FastAPI or Django service: when the service declares one and `PSO_DB_HOST` is not set, it says so and names the two ways to provide it (`pso dev --with-dependencies`, or `PSO_DB_HOST`, `PSO_DB_PORT`, `PSO_DB_NAME`, `PSO_DB_USER` and `PSO_DB_PASSWORD` in the service's `.env`). Those runtimes' variables are listed in their [configuration pages](/backends/dotnet/configuration). Details and examples: [environment configuration](/operations/local/environment-configuration).

## Preferred names and compatibility aliases

Names that changed keep working. New files and documentation use the preferred name; when both are set the preferred one wins.

| Preferred | Still accepted | Notes |
|---|---|---|
| `security.authentication.issuer`, `.audience`, `.jwks.uri`, `.publicKey.file`, `.algorithms` | `security.jwt.issuer`, `.audience`, `.jwksUri`, `.publicKeyFile`, `.algorithms` | the `PSO_JWT_*` variables set the preferred keys |
| `http.limits.maxBodyBytes`, `http.limits.upstreamTimeoutMs` | `server.maxBodyBytes`, `server.upstreamTimeoutMs` | file keys of early versions |
| `http.limits.*` and `http.rateLimit.*` in `pso.config.json`, or `PSO_CFG_http__limits__...` | `MAX_BODY_BYTES`, `UPSTREAM_TIMEOUT_MS`, `RATE_LIMIT_PER_MINUTE` and the other short names in the table above | the short names stay the highest-priority source |
| `PSO_JWT_JWKS_CA_FILE`, `PSO_JWT_JWKS_PRIVATE_HOSTS` (both runtimes) | `PSO_SECURITY_JWT_CA_FILE`, `PSO_SECURITY_JWT_PRIVATE_HOSTS` (Spring Boot's own binding of `pso.security.jwt.*`) | the generated `docker-compose.yml` sets both, so services generated by earlier versions keep working |
| `pso.http.client.services.<name>.tls.ca-file`, `cert-file`, `key-file` (PEM) | `tls.trust-store`, `tls.key-store` (PKCS12 or JKS) | either form; not both for the same purpose |
