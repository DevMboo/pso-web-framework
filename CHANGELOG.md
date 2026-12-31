# Changelog

## 0.3.2 — Level 0: create a workspace and start developing

First release since `0.3.0-rc.1`; it also contains everything listed under 0.3.1, which was not released on its own. The npm packages
are `0.3.2` and PSO Java is `0.3.2`, because its libraries changed since `0.3.0-rc.1`. The native development kits keep the number
`0.3.0` with rebuilt packages: a service created by `0.3.0-rc.1` resolves its lock file again
([migration](https://devmboo.github.io/pso-web-docs/reference/migration.html)).

### Republished on 2026-12-29, with the NestJS orchestrator

The files of this release were replaced on 2026-12-29 and the version number stayed the same. The first files (2026-12-26) do not have what
this section lists. `pso update install` refuses a version that is already installed, so an installation made from them is replaced by
extracting the new ZIP into a new folder. The native development kits changed on 2026-12-30, for Dispatch on Redis, and the
Java libraries for the same and again on 2026-12-31, for the limit of `PsoDispatch.publish`. They keep their numbers: after replacing the CLI, follow "From an earlier 0.3.2" in the migration guide.
They were replaced three more times on the same day: for the correction of `pso release:logs`, for the corrections of `pso deploy:init` and of
Kubernetes updates, and for HTTPS services on a Kubernetes connection. On 2026-12-30 they were replaced eight more times, for the correction of
`pso release:logs` on Kubernetes, for the log of a failed rollout, for mutual TLS and certificates of cert-manager on a Kubernetes
connection, for the Fastify orchestrator, for Channels, Dispatch and files in the NestJS and Fastify orchestrators, for the limit of
`Dispatch.publish` with the corrections found in the complete container environment, and for consumers that go on after Redis lost its data,
with the corrected liveness probe. On 2026-12-31 they were replaced twice, for that probe in releases through a Kubernetes connection, and for
the limit of `PsoDispatch.publish` in Spring services with a correction for RabbitMQ. All of it is below. Compare the SHA-256 with the release page.

#### Changed
- **`pso create orchestrator <name>` creates a NestJS orchestrator.** The orchestrator PSO always had is `--runtime pso` (`--runtime node`
  is still accepted and means the same, and `--structure legacy` still creates the 0.1 layout of it). Scripts that create an orchestrator
  and then edit its controllers as those of PSO must add `--runtime pso`. Existing workspaces and projects do not change.
- **`Dispatch.publish` waits at most 5 seconds for the broker, in the three orchestrators.** It waited without a limit, and an event given up by
  the caller could still be delivered later. The request is now answered with `503`: `PSO_EVENT_NOT_SENT` (not sent, never delivered later) or
  `PSO_EVENT_NOT_CONFIRMED` (sent, may still arrive). `dispatch.publishTimeout` or `PSO_DISPATCH_PUBLISH_TIMEOUT` changes the limit; `0s` removes it.
- **`PsoDispatch.publish` of a Spring service waits at most 5 seconds for the broker**, and a request that does not catch the error is answered
  with the same two `503` problems. It waited 30 seconds, and longer when Kafka or another publication on RabbitMQ blocked it, and the answer was
  `500`. `pso.dispatch.publish-timeout` or `PSO_DISPATCH_PUBLISH_TIMEOUT` changes the limit; `0s` restores the 30 seconds. The outbox does not change.

#### Added
- `files` of a Kubernetes connection reads a Secret that another tool keeps, such as a certificate of cert-manager:
  `{ secret: "<Secret name>", key: "tls.crt" }`. PSO only reads it, and the plan stops when the Secret or the key does not exist.
- A Kubernetes connection publishes a service that requires a client certificate (mutual TLS). `health.clientCertificate` names the certificate,
  key and authority, from `files`; the probes then run inside the container and present it. Before, that service never became ready.
- A Kubernetes connection publishes a service that serves HTTPS itself. `health.scheme: "https"` makes the probes use HTTPS, and `files` gives
  the service its certificate and key as files under `/run/pso/`, from secrets stored with `pso environment:secret`. Before, that service never
  became ready and had to be published with the generated manifests. Declarations without them do not change, and no new permission is needed.
- **NestJS orchestrator**, package `@pso/nestjs` (NestJS 12.7.6). NestJS runs the controllers and injects the providers;
  `MODULE.pso.ts` and `ROUTES.pso.ts` still decide what exists and who may call it, checked by the same validator as in the PSO
  orchestrator. Token validation, scopes, Problem Details, DTO rules, rate limits, TLS and mutual TLS, health, telemetry and calls to
  services follow the PSO orchestrator. It works with `create`, `dev`, `build`, `test`, `validate`, `routes:list`, `security:check`,
  `security:policy`, the reference CRUD, the generators (`pso make:*`, `make:crud`, `make:resource`, `make:client`, `crud:bind`) and
  `frontend:contracts`. `make:route --upstream` generates a call with `relay` of `@pso/nestjs`; a route with a body needs `--dto`.
  Its container is the one the PSO orchestrator has (`docker:build`, `docker:up`): an unprivileged user, a read-only file system, TLS from
  the edge, and mutual TLS to the services that require it. Documentation: Orchestrator > NestJS orchestrator. `@pso/nestjs/testing` starts the real orchestrator in a test.
- **Fastify orchestrator**, `pso create orchestrator <name> --runtime fastify`, package `@pso/fastify` (Fastify 5.12.10). Fastify receives the
  requests and runs its plugins and hooks (`configure` in `src/main.ts`), which cannot open a route; controllers, `MODULE.pso.ts`,
  `ROUTES.pso.ts`, security, DTOs, problems, generators, tests and container are those of PSO. NestJS is still the default. Tested in the complete container environment
  (`pso docker:up`, with the edge and Keycloak), and on a Linux server over SSH and a local Kubernetes cluster: deploy, update and rollback
  under traffic, restart and logs.
  Documentation: Orchestrator > Fastify orchestrator.
- **Channels, Dispatch and files in the NestJS and Fastify orchestrators**, with the commands, the classes and the checks of the PSO one.
  `make:channel`, `channels:enable`, `dispatch:install`, `make:dispatch-event` and `make:dispatch-handler` work in them; `Dispatch` and
  `ChannelPublisher` are injected. A DTO with files is received as a form, checked while it arrives and sent to the service by `relay()`;
  `relayDownload()` (`make:route --upstream --download`) streams a file of a service to the client. `@pso/http` also exports `formInput`,
  `uploadLimitFor` and `encodeMultipart`, which they use; its behavior does not change.
- An orchestrator in `pso.workspace.json` may declare `"framework": "nestjs"` or `"fastify"`. Without it, it is the PSO orchestrator.
- The documentation has an Orchestrator selector (NestJS or PSO), like the Backend one: controllers, services, dependency injection, DTOs,
  guards, calls to services and the tutorials show both. New page: Orchestrator > PSO orchestrator.

#### Tested
- Channels, Dispatch and files in the NestJS and Fastify orchestrators with a Spring service and the browser client, on Redis, RabbitMQ and Kafka, and
  with Redis in the complete container environment (`pso docker:up`): two replicas, Keycloak, mutual TLS, a replica that stops.
- The same on a local Kubernetes cluster (kind): generated manifests with a persistent volume, signed releases with an S3 compatible store, pods
  replaced, an outage of Redis, and an update while files are downloaded.
- The NestJS orchestrator on a Linux server: published over SSH with a Spring service and PostgreSQL, updated and rolled back under traffic.
- The NestJS orchestrator and a Spring service on a local Kubernetes cluster (kind), with the generated manifests and with signed releases. The limits found are in the
  documentation: Operations > Kubernetes.

#### Fixed
- A Spring service with RabbitMQ publishes again after a confirm that took too long. The first one closed its channel, and every later
  publication failed until the service was restarted.
- Dispatch on Redis goes on after Redis lost its data (a restart without persistence, a failover to an empty replica, a deleted stream), in every
  runtime. Consumers kept running with a healthy status and received nothing until they were restarted. They create their consumer group again, read
  what was published meanwhile, and write a warning. Events that were only in the lost data stay lost: persist or replicate Redis.
- `ws` 8.23.2 or newer and `glob` 15.0.8 or newer, for security advisories published on them. The Channels server asks for the patched `ws`, and new
  frontends get npm `overrides`: Module Federation brings the older `ws`, used only while developing and building. In an existing frontend, add
  `"overrides": { "@module-federation/dts-plugin": { "ws": "^8.23.2" } }` to `package.json` and install again.
- `pso deploy:init` gives an orchestrator `/health/live` as the liveness probe, for Kubernetes, Container Apps and Cloud Run. It was `/health/ready`,
  so an outage of Redis restarted healthy orchestrators again and again. In files written before, change that path or write them again with `--force`.
  A release through a Kubernetes connection does the same for an orchestrator of the workspace whose declaration has no `health.path`; the next
  `pso release:deploy` changes the probe. Other services keep the paths they declare.
- `pso docker:up`: a volume of `services.<name>.volumes` belongs to the user the service runs as. It belonged to root, so a service that stores
  files in it did not start.
- `pso channels:enable` in a Spring service without a database adds `spring-tx`. That service did not start once Dispatch was enabled. Run the
  command again in a service made before.
- `pso dispatch:install` in a Spring service writes the settings of the broker in the `dispatch` section also after `pso storage:enable` or
  `pso channels:enable`. It wrote them in the section that came last, and the service did not start.
- `pso make:files` writes the controller in `application/rest/` of a service with the current structure. It wrote it in `routes/`, which
  `pso validate` refuses.
- A second `pso make:route --upstream` in a controller of a Fastify orchestrator imported `FastifyRequest` twice, and the project did not compile.
- `pso deploy:init` writes the endpoint prefix of each service (`PSO_UPSTREAM_<NAME>_PREFIX`) for the four targets. Without it, every call from
  the orchestrator to a service with a prefix answered `404`. A .NET, Laravel, Python or Rust service receives its name and the same prefix
  (`PSO_SERVICE_NAME`, `PSO_SERVICE_PREFIX`). Write existing files again with `--force`, which replaces the changes you made in them.
- On Kubernetes, a pod that is being replaced keeps serving for 5 seconds before it stops, in the generated manifests and in signed releases. Some
  connections were refused on each update. The time to stop grows by the same 5 seconds, so the application keeps all of its own.
- A failed rollout on a Kubernetes connection shows the last 200 lines of the pod that failed. It showed three, and none of a pod that runs and
  never becomes ready. In `--json` they are `log` of the service, no longer the end of `detail`.
- `pso release:logs` on a Kubernetes connection shows the log of every pod of a service, each under its own heading. It showed only one pod.
  `--bytes` is the limit for each pod, and a longer log now keeps its newest lines. It kept the oldest ones.
- `pso release:logs <environment> --service <name>` shows the output of an application that runs under systemd. It showed only the messages of
  systemd (started, stopped). Now the last systemd events come first and the application's log follows. Servers need `pso agent:upgrade`.
- Documentation: a server deployment needs `PSO_UPSTREAM_<NAME>_PREFIX` next to the address of a service, or its calls answer `404`.
- A generated microfrontend (React, Angular and Vue) lists the records of the reference CRUD. It expected a plain list, got a page
  (`{ items, totalItems }`) and showed an empty screen. It accepts both now, says "Showing 20 of 57." when more records exist, and shows an
  error for any other answer. Microfrontends created before keep their code: copy `findAll` from a new one.
- `pso docker:up` in a development environment: an orchestrator with `RATE_LIMIT_PROVIDER=redis` starts with the Redis PSO runs. It refused to
  start, because its image says `NODE_ENV=production` and that Redis has no TLS. An orchestrator that uses Redis gets `NODE_ENV=development`
  there, unless the project sets it. Staging and production still require `rediss://`, which the Redis container of PSO does not offer.
- `waitFor` of `@pso/testing/frontend` has the type of what it really returns (never `null`, `undefined` or `false`), so the generated page
  test passes `npm run typecheck`.
- Documentation: the shortest path ends with `pso dev --install`, which installs the dependencies. It said `pso create orchestrator --install`,
  which installs nothing, so `pso dev` stopped with `dependencies are not installed`.
- The npm packages in `vendor/pso` are compared with the release of the CLI, no longer with the version of the Java libraries, so a
  release that does not change the Java libraries still refreshes them.

#### Not available in the NestJS orchestrator yet
- Channels, file uploads and downloads, and Dispatch. The commands refuse and change nothing; an application that uses them does not start.
  `make:resource --method POST` is refused too (it has no DTO for the body): use `make:crud`.

### Added
- A workspace may declare any number of orchestrators: `pso create orchestrator <name>` no longer refuses a second one. The first one
  in `pso.workspace.json` is the primary and keeps every name it had, so a workspace with one orchestrator does not change.
- Reading commands cover all of them (`validate`, `routes:list`, `security:check`, `security:policy`, `types`, `graph`, Studio).
  Commands that write in one never guess: `make:resource`, `crud:bind`, `create fei`, `frontend:contracts`, `types`, `routes:list`
  and `routes:inspect` take `--orchestrator <name>`, and `make:crud` takes `--orchestrator=<name>`.
- The edge gives each orchestrator its own API host (`services.<name>.host` in `pso.infra.json`, default: its name) and sends each
  shell to the orchestrator its `FEI.pso.ts` names. Each one has its own client certificate for services with mutual TLS.
- Each additional orchestrator gets its own `PSO_CHANNELS_REDIS_PREFIX` and `RATE_LIMIT_PREFIX`, so two orchestrators on one Redis do
  not receive each other's Channels events or share rate-limit counters. A value the application sets wins.
- `--json` output of `routes:list`, `routes:inspect`, `security:policy` and `frontend:contracts` names the orchestrator. With several,
  `frontend:contracts` and `types` return `{ "orchestrators": [...] }`.
- `docker:up`, `infra:plan` and Studio show the API address of every orchestrator (`apis` in `--json`; `api` is still the primary).
  The API Client of Studio sends a request to the orchestrator that declares the route.
- **Development identity in `pso dev` (level 0).** In a workspace without `pso.infra.json`, protected routes work with nothing
  prepared by hand: no key, no certificate, no identity provider, no Docker, no `.env`. The first `pso dev` creates an ES256 signing
  key in `.infra/identity/dev/` (never committed), the session serves its public keys on `127.0.0.1`, and every service starts with
  `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI` and `PSO_JWT_ALGORITHMS`. Security is not switched off: the services verify
  signature, issuer, audience, expiry and scopes as in production. Before 0.3.2 the default orchestrator (reference CRUD, `jwt` guard)
  stopped at start-up with `PSO_SEC_MISSING` until keys and a `.env` were written by hand.
- `pso dev:token [--scopes a,b] [--sub <name>] [--ttl <seconds>] [--json]`: signs a development token with that key. By default it
  carries every scope the orchestrator's routes require, for the subject `dev`, valid one hour. The Studio API Client signs as the
  same `dev` user.
- **Development database for Spring services (level 0).** A Spring service with PostgreSQL (the default CRUD, `--db postgres`) that
  receives no `DB_URL` runs under `pso dev` on a real embedded PostgreSQL: no Docker, no installed server. It is the native
  PostgreSQL the service's tests already use, declared in a Maven profile, `pso-dev-db`, with `src/dev/java/.../DevDatabaseConfig.java`;
  `pso dev` activates the profile and the Spring profile of the same name. The data lives in `.infra/work/db/<service>/` and
  survives restarts. Before 0.3.2 the default service stopped at start-up with `Connection to localhost:5432 refused`.
- `pso database:enable postgresql` adds the same to an existing service (and to one created before 0.3.2); a second run changes
  nothing.

### Rules
- A service that configures its own key source (`PSO_JWT_JWKS_URI` or `PSO_JWT_PUBLIC_KEY_FILE`) keeps it: the development identity
  is applied as one group or not at all. A service started with `PSO_ENV=production` or `staging` never receives it.
- A workspace with `pso.infra.json` uses the identity provider declared there; `pso dev:token` is refused and points to
  `pso infra:token`.
- A damaged development key is reported, never replaced silently (tokens already handed out would stop working).
- The development database is never part of `mvn package` or the container image: the profile adds it to `spring-boot:run` only, and
  `DevDatabaseConfig` refuses to start with a `prod`, `production` or `staging` Spring profile. `pso dev` does not use it when the
  service receives a `DB_URL`, runs with `PSO_ENV=production` or `staging`, or in a workspace with `pso.infra.json`.
- `pso dev` stops the development database with its service. On Windows a service is ended by force, so its own shutdown never runs:
  `pso dev` stops the PostgreSQL server that runs on exactly that data folder, and at the next start one left by a session that crashed.

### Changed
- `pso security:check`: `SEC005` (a `jwt` guard without issuer, audience or key source) is `info` in development when the workspace
  has no `pso.infra.json`, because `pso dev` provides the development identity; it stays `high` for production, staging and a declared
  infrastructure.

### Fixed
- PSO Channels accepts only the origins of the shells that talk to that orchestrator.
- `pso deploy:init --target kubernetes` wrote the pod labels beside `labels:` instead of under it, so the API server refused every
  Deployment. `deploy:validate` now reports such files (`pod-labels`); `deploy:init --force` writes them again. `PSO_JWT_ALGORITHMS`
  of the generated ConfigMap now reaches the containers.
- Deployment over SSH: a domain and port that another PSO application of the server already serves is now refused in the plan. nginx only
  warned, so one application could silently take the address of the other. Two applications without a domain on one port are refused too,
  and `pipeline:validate` refuses two services with the same route in one deployment. Servers get the check when their agent is upgraded
  (`pso agent:upgrade`).
- Static frontends over SSH: the plan again refuses a site directory that nginx cannot read (`403` for every file). The check ran, but
  its result was lost. A `staticRoot` open only to its group is accepted. This also needs `pso agent:upgrade`.
- `pso security:check` decided whether a private key is ignored by Git from the root `.gitignore` only, without negation, so every key
  of the `.infra/` allow-list (CA, certificates, identity, the development key) was reported as `SEC001` (critical). It now asks Git
  (`git check-ignore`) in a repository and otherwise evaluates every `.gitignore` the way Git does (nested files, anchors, `**`,
  negation, ignored folders).

### Documentation
- Quick start: the four-command path. Running the environment: no keys or `.env` to write; the first authenticated request uses
  `pso dev:token`. Fixed the log path (`.infra\work\logs`), the route of the example (`/products`) and the description of a
  missing configuration (the process refuses to start; it does not deny every request).

### Added: Rust services (experimental)
- `pso create service <name> --runtime rust --experimental` creates a Cargo project on Tokio with PSO's own crates: deny-by-default
  JWT security, RFC 9457 problems, mutual TLS, PostgreSQL with migrations, health, metrics, JSON logs, the reference Product CRUD and
  `pso test` (with `--coverage` and `--watch`). Without `--experimental` the command stops before it writes anything.
- PSO Dispatch on Redis Streams, RabbitMQ and Kafka with signed publishers and the transactional outbox, notifications for PSO
  Channels, calls to other services (service tokens, token exchange, retries, circuit breaker), a token revocation list and RFC 7662
  introspection, and spans exported over OTLP.
- The crates ship as source with the CLI and are not on crates.io. A deployment to a server with `pso deploy` has not been validated.

### Changed: one visual identity
- PSO Studio uses the accent of the documentation, the colors of the PSO logo (pink `#e66fb0`, periwinkle `#7d90ff`), in both
  themes; it used a cyan accent of its own. Neutrals and status colors were already shared.
- The default theme of a generated FEI (`shell.css` of `@pso/frontend-react` and `@pso/frontend-client`) uses the same palette
  instead of its blue one. An application that sets its own `--pso-*` values is not affected.
- A generated FEI uses the PSO logo as favicon (`public/favicon.svg`), and the standalone page of a MEI
  (`pso frontend:dev --standalone`) has it too; before, a FEI showed a blue "P" and a standalone MEI none.
- The error pages of the edge (`502`, `503`, ... shown in front of an application) use the same palette, in both color schemes;
  their style hash in the Content-Security-Policy follows automatically.

### Security: patched glob and minimatch in Vue frontends
- `@vue/test-utils` brings `js-beautify`, whose newest release (2.0.3) still asks for `glob` 13 and `editorconfig` 3; they lock
  `glob` 13.0.7 and `minimatch` 10.2.6, both with security advisories (an absolute `ignore` pattern bypassed, no brace-expansion
  limit on `ignore`, `minimatch.escape()` mismatches, globparts amplification). A generated Vue FEI or MEI now has the npm override
  the framework's own workspace already had (`js-beautify`: `glob` ^14.0.6, `editorconfig` ^4.0.3) and locks `glob` 14.0.9 and
  `minimatch` 11.0.20. `pso testing:install` adds the same override to an existing Vue frontend and keeps one you already have.
  For a Vue frontend created before, run `pso testing:install --fei <name>` (or `--mei`), or add the override yourself.
- The Vue chat fixture is relocked the same way.
- The lockfiles of the framework and of the Vue chat fixture have `minimatch` 11.0.31 (GHSA-p9q2-3w37-w9wr, corrected in 11.0.25: a crafted
  pattern takes too long to compile). Only tests use it. In a Vue frontend whose `package-lock.json` has an older one, remove the
  `node_modules/minimatch` entry from that file and the folder of the same name, and run `npm install`.

### Fixed: `pso services:health` sees services running in containers
- `pso services:health` and `pso services:inspect` only probed the declared port on this machine. A service started with
  `pso docker:up` publishes no port (only the edge does), so it was reported `DOWN` while it was healthy. When nothing answers on
  the port, they now report the health check of the workspace's running container (`UP catalog container shop-local-catalog-1
  (Docker health check) healthy`). A stopped container is named next to `DOWN`. A port that answers still decides, because that is
  the process `pso dev` started. `--json` adds `via` (`host` or `container`), `container` and `containerHealth`.
- The Probe column of PSO Studio's Services page showed "no response" next to a healthy container. It now names the check that
  decided.

### Fixed: what the tutorials found in the native runtimes
- `pso dispatch:install redis` in a Laravel service pinned `predis/predis` 3.8.0, which Composer refuses (security advisory), so
  `composer.lock` was not updated and `pso test` stopped with `PSO_TEST_DEPENDENCY_MISSING`. The pin is now 3.8.2, and the lock
  is updated.
- `pso make:dispatch-handler` in an ASP.NET Core service wrote the payload record as `(string Id)` whatever the event declared. The
  record now has one property per declared field (`OrdersPlaced(string OrderId, bool? Fail)`), and optional fields are nullable.
- `pso make:app` in a Django service wrote the application's files only. It now also adds the application to `INSTALLED_APPS`,
  includes its `urls.py` under the service prefix in `config/urls.py`, and adds `COPY <app> <app>` to the `Dockerfile`. Each
  change is made only if it is missing.
- `pso dispatch:outbox` in an ASP.NET Core, Laravel, FastAPI or Django service always failed (exit 1), and some hints were out of
  date (`OUTBOX_TABLE_SQL`, a static `Outbox::publish()`, `INSTALLED_APPS` for a service that already has it). The command now
  checks what the SDK's outbox needs in that service. If it is set up, it prints how to publish and exits 0. If something is missing,
  it exits 1 and says what to add.
- `pso make:client` for a service without a contract suggested `pso make:contract --service <name>`, which ASP.NET Core, Laravel,
  FastAPI and Django services do not support. For these services the hint now names the orchestrator's contract folder.
- `pso routes:inspect` named a FastAPI router as the handler even when `app/main.py` did not include it, so the service answered
  `404`. Such a router is now marked "not included in app/main.py", with the line to add.
- `pso deploy:plan --target native` failed on an ASP.NET Core, Laravel, FastAPI or Django service with "artifact missing or does
  not match its checksum", because these services record a lock file, not a program. It now says directly that they are deployed as
  images, and points to `pso deploy:plan --env <name>`.
- `pso build` printed and ran `uv sync --locked` twice for FastAPI and Django services.
- `support/scripts/interop/dispatch-matrix.mjs` used the paths from before the repository reorganization (`/repo/scripts/...`), so
  no agent started.

### Fixed: empty tables in PSO Studio
- The Deployment page of a workspace without a frontend shell (FEI) said "Nothing matches. Adjust the filters to see rows." under
  Frontend publication, on a page with no filter. It now says that there is no frontend to publish, and shows `pso create fei <name>`.
- Every Studio table that is empty but has no filter (certificates, containers, hosts and others) used the same "Adjust the filters"
  text. Only the tables that have filters (Services, Routes, the log list in Observability) say it now. The others say that there is
  nothing of that kind yet.

### Fixed: the native runtimes (ASP.NET Core, Laravel, FastAPI, Django)
- `pso make:migration` wrote a Flyway SQL file into any service, which none of these runtimes reads. It now runs the runtime's own
  tool (`dotnet ef migrations add`, a Laravel migration file, an Alembic revision, `manage.py makemigrations`), natively or in the PSO
  toolchain image, and lists the files it created. `--dry-run` shows the command and writes nothing.
- `pso create service --template empty` left the reference CRUD in shared files (DbContext and `Program.cs`, `routes/api.php`,
  `main.py` and the Alembic environment, `settings.py`, `urls.py` and the Dockerfile), so the service did not compile in any of the
  four runtimes. Template lines that belong to the CRUD are now marked and left out. Every template has a health test, so `pso test`
  of an empty service runs; FastAPI's first revision creates the outbox table and the products table moves to the second.
- `pso dev` without `pso.infra.json` gave a native service no identity and no prefix: Django did not start
  (`PSO_SERVICE_NAME` missing) and the others answered at `/`. `PSO_SERVICE_NAME` and `PSO_SERVICE_PREFIX` now come from the
  workspace, like `PORT`. A service with a database and no `PSO_DB_HOST` gets a note on how to provide one.
- `pso create orchestrator` bound its reference `products` module to a service only when that service was Spring Boot; with an
  ASP.NET Core, Laravel, FastAPI or Django `catalog` it waited for a `products` service that never came, and every route answered
  `502`. The reference CRUD of every runtime is now recognized.
- `pso docker:up` built a service image only when no image of that name existed. The name is `<workspace>-<service>:<env>`, so a
  second workspace with the same name started the first one's image, even of another runtime. The workspace now records the images
  it built (`.infra/work/images.json`) and builds again an image it did not build, with a note.
- `pso routes:inspect` found the handlers of Spring services only; for the other runtimes it said `handlers: none found`. It now
  names the ASP.NET Core controller, the Laravel routes file and its controllers, the FastAPI router and the Django URLs and view set.
- `pso security:check` reported `SEC005` (the orchestrator will refuse to start) and Studio's Security page reported the JWT settings
  missing in a workspace with `pso.infra.json`, although the infrastructure engine generates them into `.infra/env/<env>/<orchestrator>.env`.
  Both now read that file too.
- Studio showed every service as stopped while it ran in containers (`pso docker:up`): it probed the declared port on the host, which
  containers do not publish. It now reads each container's health check when the service has no `pso dev` process.
- Studio's Dispatch graph placed a service that consumes an event it also publishes in an ever later column: the graph grew empty
  columns and the services were drawn outside the panel. Edges that close a cycle no longer move their target.
- Studio's Observability page explained a service it cannot measure with the Spring OpenTelemetry starter whatever its runtime; an
  ASP.NET Core, Laravel, FastAPI or Django service is now described by its `/metrics` endpoint and JSON log.
- `pso security:policy` and `pso security:check` checked deny-by-default only in Spring Boot services. They now check that an
  ASP.NET Core, Laravel, FastAPI or Django service is wired to its kit's deny-by-default security (`SEC006` when it is not).
- .NET: `pso dev` ran `dotnet watch run` in the service folder, which holds the solution, and failed; it now runs the web project.
- Containers: a service could not call another one directly, because the infrastructure engine wrote `PSO_UPSTREAM_*` for the
  orchestrator only and the contract refused those names. `services.<name>.calls` in `pso.infra.json` now gives a service the
  upstreams it calls, with a client certificate of its own for a mutual-TLS target. Service credentials, retries and the circuit
  breaker of an upstream (`PSO_UPSTREAM_<NAME>_AUTH*`, `_RETRY_*`, `_CIRCUIT_*`) may be set in `environment`.

### Security: CORS in the native kits, a Laravel version Composer accepts
- The Laravel, FastAPI and Django kits validated `PSO_CORS_ALLOWED_ORIGINS` but never applied it. They now apply the policy the
  ASP.NET Core kit has: only listed origins (exact, echoed, never `*`), the methods `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, the headers
  `Authorization`, `Content-Type` and the correlation header, no credentials, and a preflight answered before authentication. Without
  the variable no origin is allowed. One policy class per language (`Pso\Http\Cors`, `pso.cors`) holds the rule.
- Laravel: the kit removes Laravel's own `HandleCors` middleware, whose default configuration allowed every origin on `api/*`; a
  service with the prefix `/api` answered any origin.
- New Laravel services pin `laravel/framework` 13.48.0. Composer 2.9 refused to lock 13.44.1 (published advisories, fixed in
  13.46.0), so `pso create service --runtime laravel` could not lock and `pso test` ran no test.

### Documentation: fewer sections, grouped submenus
- The documentation has 15 sections instead of 20, and long sections are split into collapsible groups. Nothing was removed:
  109 pages moved, and each old address redirects to the new one.
- **Concepts & Architecture** now holds Core Concepts, Architecture and Architecture Decisions, in three groups: application
  structure, why PSO works this way, and which one to choose.
- **Run & Deploy** now holds DevOps, Infrastructure and Cloud, grouped by task: local development, the infrastructure engine,
  containers, servers and cloud, CI/CD, logs and observability, releases and signing, and troubleshooting.
- **PSO Studio** is its own section. It gathers the Studio pages that were spread over DevOps, Infrastructure, Frontend, Testing
  and Cloud.
- **Backends & Microservices**: the pages that apply to every runtime (contracts, registration, security, service-to-service calls,
  runtimes) sit next to the per-runtime groups. The Spring Boot microservice architecture page moved into the Spring Boot group.
- Orchestrator, Security, Event Dispatch and Frontend group their advanced pages: requests (DTOs, guards, middleware, uploads,
  lifecycle) and connections; transport and keys, and protection; operating Dispatch; shipping a frontend.
- Fifteen pages outside the tutorials now show the matching PSO Studio screen: Routes, Modules, Security, Certificates, Hosts,
  Infrastructure, Containers, logs, Deployment, Dispatch, Diagnostics and the API Client.

### Documentation: a Backends section, one group per runtime
- The "Spring Boot" section becomes "Backends", with a group for each runtime in the order of the technology selector: Spring Boot,
  ASP.NET Core, Laravel, FastAPI and Django. Each new group has the same pages: overview, configuration, database, security, calls to
  other services, events and testing. The sidebar shows a group as a nested list with the runtime's mark, opens the group of the
  reader's chosen backend, and the breadcrumb names the runtime.
- The Java-specific pages of "Microservices" (project structure, Spring Boot integration, persistence, Maven dependencies, the 0.1
  hexagonal layout) move to the Spring Boot group; "Microservices" keeps what every runtime shares.
- Every old address (`spring/...`, the moved `microservices/...` pages) still works: the site keeps a page there that sends the reader
  to the new one (`MOVED` in `packages/cli/src/portal/content.ts`).

### Documentation: code blocks without a horizontal scroll
- Wide JSON is laid out when the page is built: a value stays on one line when it fits, otherwise one member per line. The Markdown
  keeps the exact text a run printed, so Verified blocks still match their evidence. JSON Lines written in a `json` fence are shown as
  the log output they are.
- Every other wide line (commands, output, source) wraps under its own indentation with a hanging indent instead of scrolling; the Copy
  button still copies the original text. A browser test checks that no block on the widest pages scrolls sideways, at desktop and mobile
  widths.

### Documentation: one rule for "partial"
- "Partial" has a definition ("Page status" in `support/docs/documentation-authoring.md`): a page is partial only when a capability of
  its own subject is missing and that is not a recorded design decision. Each missing capability has exactly one home page; limits of
  validation, distribution or design are stated in the status note with fixed lead-ins (`Not implemented`, `Not validated`,
  `Distribution`, `By design`) and never make a page partial. 34 pages were partial; 13 were after the reclassification, and none is after the capabilities below; each was the home of a capability listed
  in the new `MISSING_CAPABILITIES` (`packages/cli/src/unimplemented.ts`). `docs-status.test.ts` keeps the pages and that list in step.
- An unknown `status` value now fails the portal build. `stable`, on 15 pages, was read as `implemented` without anyone seeing it.
- Corrected claims that a capability was missing while it existed: TLS on the orchestrator's own listener (since 0.2.0; it now has a
  test, `inbound-tls.test.ts`), Spring `hasRole` (the roles claim becomes `ROLE_*`), the rate-limit metric `pso.ratelimit.decisions`,
  trace context inside the Dispatch envelope, the outbox of the native runtimes, mutual TLS into Spring services, the `custom`
  authentication provider, and a frontend recovery test that was run. The list of unsupported capabilities given to AI assistants no
  longer tells them that inbound TLS and envelope trace context do not exist, and the parity test now guards both (its old check that
  "the orchestrator has no HTTPS listener" missed the listener that was there).
- The installation page pointed to the 0.2.0-rc.7 download; it points to the current release.

### Added: capabilities that kept pages partial
- `pso dispatch:health`: the Dispatch state of each running service (up, down, unreachable, not exposed, disabled) with its
  published, consumed, retried and dead-lettered counters, read from each runtime's health and metrics endpoints; exit 1 when a
  service is down or unreachable. Spring Boot services get a `dispatch` health component (`/actuator/health/dispatch`).
- `pso security:init` (writes the identity settings, checked by the same loader the orchestrator starts with),
  `pso security:inspect` (the effective security configuration and the source of every value, offline, secrets never shown) and
  `pso security:doctor` (live checks of the key source, clock, certificate dates and a development token; exit 1 on a failure).
- `pso security:audit` scans every Maven project for known vulnerabilities with OSV-Scanner (`PSO_OSV_SCANNER` names another
  binary). A scan that cannot run is reported as such; `--strict` fails on it.
- Failed outbox rows can be listed and replayed in Spring Boot (actuator endpoint `psooutbox`, off by default), ASP.NET Core
  (`pso:outbox` through `RunPsoOutboxCommandAsync`), Laravel (`pso:outbox-failed`, `pso:outbox-replay`), FastAPI
  (`python -m pso_fastapi.outbox`) and Django (`manage.py pso_outbox`). A replay publishes the original event again with its id and
  is written to the log; no schema change.
- Channel events declared in a contract have typed payloads in the frontend (`createChannels`), and the frontend contract carries
  them under `channels`.
- The Node orchestrator creates Dispatch spans (`<channel> publish`, `<channel> process`) with the attributes of the Java and
  .NET runtimes, so a trace continues across the broker; nothing runs when traces are off.

- Token revocation and RFC 7662 introspection, opt-in, after local JWT validation, in the orchestrator, Spring Boot and the
  .NET, Laravel, FastAPI and Django kits: a revocation list file (by `jti`, or by subject and issue time; reloaded when it changes)
  and an introspection endpoint with a bounded cache and a `closed` (default) or `open` failure policy. The orchestrator can also
  use a Redis set of revoked `jti`. A refused token gets the same `401` as an expired one; the reason goes to logs and metrics.
  Spring finding `SPR016` flags a literal client secret, a plain-http introspection URI and an unknown failure policy.

- OAuth 2.0 client credentials (RFC 6749 §4.4) and token exchange (RFC 8693) for calls between services, opt-in per upstream, in the
  orchestrator, Spring Boot and the .NET, Laravel and Python kits: the token is cached, renewed before it expires, never logged, and
  the upstream is not called (`503`) when none can be obtained. The upstream never receives the caller's own token.
- Bounded retries (idempotent requests; POST/PATCH only with `Idempotency-Key` and `PSO_UPSTREAM_<NAME>_RETRY_NON_IDEMPOTENT=true`;
  502/503/504, connection errors and timeouts; full-jitter backoff; `Retry-After` honored) and an opt-in per-upstream circuit
  breaker in every runtime's outbound calls; an open circuit answers `503 PSO_UPSTREAM_UNAVAILABLE` with `Retry-After`.
- `pso make:client` generates a typed client from another service's contract (types, enums, one method per operation) for the
  orchestrator, Spring, ASP.NET Core, Laravel, FastAPI and Django, on top of each runtime's service client; an edited generated file is
  never overwritten without `--force`. Contracts may declare `schemas` and per-operation `request`/`response`/`query`
  (`PSO_CONTRACT_SCHEMA`).
- OpenTelemetry logs export, opt-in (`PSO_OTEL_LOGS=true`), in every runtime, after redaction and with trace and span ids.
- Dispatch consumer lag and dead-letter depth, sampled from Redis Streams, RabbitMQ and Kafka off the message path
  (`PSO_DISPATCH_BACKLOG_INTERVAL`), in the orchestrator diagnostics and metrics, a Studio **Dispatch backlog** panel,
  `pso dispatch:health` and the Prometheus `/metrics` of every runtime.
- Broker-side delayed redelivery (`retry.mode: delayed`, opt-in) on Redis Streams, RabbitMQ (TTL queues, no plugin) and Kafka (retry
  topics) in every runtime: a failed message is scheduled on the broker, survives a consumer restart and is dead-lettered after the
  last attempt. The default stays the in-process retry.
- A Kubernetes connection provider: `pso connection:add --provider kubernetes --context <ctx> --namespace <ns>`, then the same
  release commands (sign, plan with a server-side diff, deploy with rollout wait and automatic rollback of a failed rollout, status,
  history, logs, rollback). Only signed releases with image digests; it works with a namespace-limited identity, adopts nothing it did
  not create and never writes the kubeconfig. PSO calls no proprietary cloud API (ECS, Container Apps, Cloud Run) by design.
- Declarative plugins (`pso-plugin.json`: generators, validation rules, commands), registered with `pso plugin:add` and pinned by
  an integrity hash; discovery and validation never run plugin code.
- Incremental discovery: unchanged files are not parsed again (`.infra/work/cache/discovery.json`; `--no-cache`, `PSO_NO_CACHE=1`),
  with results identical to a full run.

### Changed: retries of the native kits
- The native kits (.NET, Laravel, Python) now retry 502, 503 and 504, and no longer retry a POST that carries an `Idempotency-Key`
  unless `PSO_UPSTREAM_<NAME>_RETRY_NON_IDEMPOTENT=true` (the Spring rule).

### Fixed: Spring health without Dispatch
- The Spring `dispatch` health component reported a service with Dispatch switched off as `DOWN`, so `/actuator/health` answered
  `503` for every Spring service without Dispatch. It now reports `UNKNOWN` with `state: disabled`, which leaves the service healthy.

### Security
- The .NET kit pins `Microsoft.Bcl.Cryptography` 10.0.16 (CVE-2026-128145, GHSA-jhxf-6qff-p2jg); it came as 10.0.2 through
  `Microsoft.IdentityModel.Tokens`, and the advisory stopped every .NET build, which treats NuGet warnings as errors. Generated .NET
  services carry the same pin (`Directory.Packages.props`, transitive pinning on).
- Found by a local penetration test of a generated workspace (24 attacks on authentication, authorization and the edge; none got in):
  - every orchestrator response now carries `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` (OWASP guidance for
    APIs). A response relayed from a service keeps the service's own policy; downloads keep `sandbox`.
  - connections that never finish their request headers are closed close to `HEADERS_TIMEOUT_MS`. Node checks for expired
    connections every 30 s by default, so with the 10 s default a slow-header connection could stay open for up to 40 s; the
    orchestrator now checks every second (half the timeout when it is shorter).
  - text with a NUL character (`\u0000`) is refused with a 400: by the orchestrator's DTO validation and, in Spring services, while
    the body is read. It is valid JSON, but PostgreSQL refuses it in text columns and the service answered 500.
  - an upstream error whose body is not JSON (the HTML page a servlet container writes before the application runs) is no longer
    relayed: the orchestrator answers its own problem for the same status (5xx becomes 502). JSON errors of a service pass unchanged.
  - a route parameter that decodes to a path separator (`%2F`, `%5C`) or a control character matches no route (404), so
    `/customers/..%2F..%2Factuator%2Fenv` never reaches a service.
  - Dispatch checks event ownership, not only the signature (all five runtimes). A consumer could be sent an `orders.placed` that
    named itself (or another trusted service) as the source, signed with that service's own valid key, and handled it as if `orders`
    had published it. With publisher authentication on, a consumer now refuses an event it only consumes (`publish: false`) when the
    envelope names the consumer itself, and, when the declaration names the publisher with the new `from` field, any source other
    than that publisher. The event goes to `<channel>.dlq` with `PSO_DISPATCH_UNTRUSTED:not-producer`. `pso dispatch:validate` reports
    a `from` that names a service which does not publish the event (`PSO_DISPATCH_016`) and suggests `from` where exactly one service
    publishes a consumed event (`PSO_DISPATCH_017`). Add `"from": "<publisher>"` to every consumed event to close the gap fully.
  - Generated databases: the service no longer connects as a Postgres superuser. With the old setup, the service's own credential could
    run operating-system commands in the database container (`COPY ... FROM PROGRAM`). The service's role (same name, same password)
    now owns only its database, without SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS. The superuser is `postgres`,
    with a random password made at every start and never stored, so it cannot log in over the network (`docker exec ... psql -U
    postgres` still administers it). Only new volumes get the new roles: an existing volume keeps its superuser role until it is
    dumped and restored into a new one (Security model > Database roles).
  - Spring Boot 3.5.16 (was 3.5.6) in generated services and in the Java kit, with `jackson-bom.version` 2.21.10 and `log4j2.version`
    2.25.6 pinned above what that parent manages. This fixes known vulnerabilities in Jackson, Spring Framework, Spring Data, Logback
    and Log4j. Two critical Spring Framework advisories (XSLT views and SSE rendering, features PSO does not use) are fixed only in
    Spring Framework 7 (Spring Boot 4). Existing services: set the parent to 3.5.16 and add the two properties.
  - `pso docker:build` and `pso deploy --env` build with `--pull`, so a rebuild picks up the security updates of the base images
    (`--no-pull` for offline work).
  - Microfrontend builds now replace `__PSO_ALLOW_DEV_TOKEN__` at build time, as the shell build does. The shell code a microfrontend
    bundles read it as a page global, which an injected element (`<a id="__PSO_ALLOW_DEV_TOKEN__">`) could have made truthy.

### Fixed (found by the chat fixtures)
- `pso frontend:dev` gave the shell no microfrontend in the standard layout: the development runtime configuration looked for MEIs
  beside the FEI (`frontends/*`), while `pso create mei` puts them in `frontends/modules/`, so every MEI showed "is not registered
  in the application". It now takes the MEIs of `pso.workspace.json`, wherever they are, plus both folder layouts.
- The favicon of a FEI is anchored at the base path at build time: with base path `/` (no `<base>` element), a nested route such as
  `/conversation/general` asked for `/conversation/favicon.svg` and got `404`.
- PSO Testing (`@pso/testing/dom`) exposes `Document` and `HTMLDocument`, plus the form elements and `SubmitEvent`. Vue's
  `v-model` checks `instanceof Document` whenever it updates a field, so a MEI test that typed into a field failed with
  "Document is not defined" and the page stopped updating.
- The sign-in page of a generated FEI pointed to `pso idp:dev token`; it now names `pso dev:token` (level 0) and
  `pso infra:token`, and no longer says that a reload ends the session (development builds keep the pasted token in the tab).

### Added
- Fixtures `pso-chat-vue` and `pso-chat-angular`: the same chat (an orchestrator with a real-time channel, a FEI, a rooms MEI and a
  conversation MEI) in each framework, with MEI tests and a two-person browser check.

### Fixed
- A FEI on a dark system painted its first frame, and its start-up error page, in the light theme: until the runtime sets
  `data-theme`, the system preference now applies.

## 0.3.1 — One infrastructure folder

The npm packages are `0.3.1`. PSO Java (`0.3.0-rc.1`) and the native development kits (`0.3.0`) are unchanged: projects generated
by this CLI keep building against them.

### Changed
- **`.infra/` is the workspace's only infrastructure folder.** `pso dispatch:install` writes its local broker file to
  `.infra/dispatch/<provider>.compose.yml` instead of a root `infra/dispatch/` folder. A broker file written by an earlier version is
  kept and used; no second copy is made.
- **`.infra/custom/` holds the workspace's own infrastructure files** (compose overrides, scripts and systemd units for the deployment
  host, nginx snippets, runbooks). It is committed, and PSO never writes, renders or deletes anything in it. `pso create workspace`
  creates it with a README.
- **Version control follows an allow-list.** `.gitignore` and `.infra/.gitignore` both ignore everything under `.infra/` except
  `.gitignore`, `custom/` and `dispatch/`. Key material, secrets, state, published sites and deployment records stay out of Git,
  anything PSO adds later is ignored from the start, and either file alone still protects the keys. The old whole-folder rule
  (`.infra/`) made `.infra/custom/` impossible to commit: `pso infra:apply` replaces it and leaves every other line of `.gitignore`
  unchanged.
- **Bounded growth of `.infra/`.** `pso frontend:publish --env` keeps the newest 5 releases of each shell and microfrontend
  (`--retain <n>`, or `--retain all`); a site you manage with `--site` keeps everything unless `--retain` is given. `pso deploy --env`
  keeps the newest 10 release records and bundles of each environment. The active release and the one it replaced always stay.
- **The CLI's local work state moved from a root `.pso/` folder to `.infra/work/`** (the `pso dev` registry and logs, the test run
  history and exported reports, the build artifacts of `pso build`, the Studio's API client history and preview site). The workspace
  root keeps one hidden PSO folder. A root `.pso/` of an earlier version is renamed to `.infra/work/` the first time the CLI uses it,
  when it holds only what the CLI wrote there; otherwise `pso infra:consolidate` reports what is left. `.infra/work/README.md` says
  what each entry is and what may be deleted.
- **Each project's own `.pso/` folder stays where it is** (generated frontend code, the vendored development kit of a native service,
  raw test results, the manifest of `pso orchestrator:manifest --write-manifest`), because the project's build and Docker context read
  it. It now gets a README that says so.
- **Bounded growth of test results.** The run history keeps the newest 50 runs (as before), the exported reports PSO writes for itself
  the newest 30 (a report written with `--out` is never touched), and each project's `.pso/test-results/` the newest 10 runs.
- `pso infra:validate` also reports certificates and identity keys tracked by Git, not only secrets and the authority.

### Added
- `pso infra:consolidate`: brings a workspace made before 0.3.1 to one folder. Without `--apply` it only reports. `--apply` moves
  `infra/dispatch/` into `.infra/dispatch/` and updates the ignore rules; `--include-custom` also moves the rest of a root `infra/`
  folder into `.infra/custom/`; `--rewrite-references` updates the scripts and documents that name the moved paths, with a backup
  of each file in `.infra/backups/<run>/`. Database migrations are reported and never rewritten, because migration tools record
  their checksum. Identical duplicates are removed, a destination with different content is reported as a conflict and both copies
  are kept, and the root folders of the 0.1 commands (`tls/`, `idp/`, `keys/`) are reported and left in place. The entries of a root
  `.pso/` folder that the CLI wrote move into `.infra/work/`.
- `pso frontend:prune [<project>] --env <name> | --site <dir> [--retain 5]`: applies the retention rule to sites that grew before
  0.3.1.

### Security
- Frontend projects generated by `pso create fei|mei` use `postcss` 8.5.35 (was 8.5.6: arbitrary `.map` file read through
  `sourceMappingURL` and XSS through an unescaped `</style>` during the build) and `@module-federation/enhanced` 2.9.7 (2.9.3 pinned
  `ws` 8.21.3, open to memory exhaustion through unbounded automatic pong responses).
- `@pso/channels` requires `ws` `^8.23.0` for the same reason.
- An existing frontend project keeps the versions it was generated with: raise `postcss` to `8.5.35` and
  `@module-federation/enhanced` to `2.9.7` in its `package.json`, then run `npm install`.

### Upgrading
- Run `pso infra:consolidate` in each workspace and read the report. A deployment host that runs files of the old `infra/` folder from
  a checkout of the repository finds them under `.infra/custom/` after its next update: update installed units and scripts there.

## 0.3.0-rc.1 — Ecosystem, PSO Testing, PSO Studio and adaptive documentation

First release candidate of 0.3.0 (npm packages `0.3.0`; PSO Java `0.3.0-rc.1`; the native development kits `0.3.0`; earlier releases are
kept for rollback). **The Windows installer and the portable ZIP are not Authenticode-signed.**

### Added
- **Backend runtimes.** `pso create service <name> --runtime dotnet|laravel|fastapi|django` (Spring Boot stays the default). Each runtime
  has its PSO development kit (NuGet `Pso.AspNetCore`, `Pso.EntityFrameworkCore`, `Pso.Dispatch.*`; Composer `pso/laravel`; Python
  `pso-sdk`, `pso-fastapi`, `pso-django`), shipped with the CLI and vendored into each service: JWT and scopes, RFC 9457 problems,
  mutual TLS, rate limits, health, structured logs, the reference Product CRUD, Dispatch on Redis, RabbitMQ and Kafka with publisher
  signatures, the transactional outbox, PSO Channels publishing, and OpenTelemetry tracing. `build`, `test`, `dev`, `make:*`, Docker,
  the infrastructure engine and remote deployment follow the runtime; missing toolchains run in pinned containers.
- **Frontend frameworks.** Angular and Vue shells and microfrontends (`--framework angular|vue`) beside React, composed in any
  combination through the framework-neutral lifecycle contract 1.1 (`mount(el, props) -> { update, unmount }`). Angular component
  styles work under the production Content-Security-Policy through a per-response style nonce.
- **Spring Boot Dispatch tracing.** With `pso-observability-starter`, Spring producers, consumers and the outbox relay write and continue
  the W3C trace context of the envelope, like the native kits: one trace crosses Node, .NET, Spring, Python and PHP.
- `pso update list` and `pso update rollback --to <version>`: return to a selected installed version, checked against its hashes.
- **PSO Testing**, one testing experience for every project type, on each ecosystem's own runner: `pso test` (every project, unit
  tests by default; `--type contract|integration|e2e|all`, `--filter`, `--failed`, `--coverage` with thresholds, `--watch` for Node,
  `--json`, `--report json|junit|html`), `pso test:report`, `pso test:history`, `pso testing:install` (idempotent, keeps existing
  tests and configuration, refuses incompatible projects before writing, updates the locks, `--dry-run`) and `pso make:test`
  (a native test skeleton of an existing component, Arrange/Act/Assert, pending scenarios; a real declaration check for a Dispatch
  event with `--type contract`). One versioned report (`pso.test-report/1`) with stable test ids, `PSO_TEST_*` diagnostics (location,
  expected, actual, structured differences, exception, stack; fields a runner does not report are marked as such), real coverage
  from JaCoCo, Cobertura, Clover and LCOV, redaction of secrets, bounded parallelism, timeouts and cancellation that stop the whole
  runner process tree and its toolchain container.
- PSO testing libraries, test dependencies only: `com.pso:pso-test` (extended), `Pso.Testing` (NuGet), `pso/testing` (Composer),
  `pso-testing` (Python, with a pytest plugin) and `@pso/testing` (npm: assertions, upstream, security, Dispatch, contracts, Channels
  and log doubles, and FEI/MEI harnesses for React Testing Library, Angular TestBed and Vue Test Utils on `node:test` and jsdom).
- Every new project starts with real tests, its test dependencies and coverage configuration; Studio has a **Testing Center**
  (projects, runs, failures with a source excerpt, coverage, history; runs started and cancelled from the page with `pso studio --testing`).

### Changed
- **PSO Studio**: a refined visual system and shell (Hallmark redesign): one indigo accent from the PSO mark, OKLCH tokens for the dark
  and light themes, a sidebar grouped into Application, Quality, Messaging, Platform, Delivery and Tools, a breadcrumb top bar, figures
  as one divided strip, a primary action per screen, flat panels, all eight control states, focus rings on graph nodes, and no
  horizontal scroll down to 320 px. Every action, route, handler and data source is unchanged.
- **PSO Docs**: a 0.3.0-rc.1 home page with an ecosystem map (frontends, PSO Edge, the orchestrator, the five backends, optional
  Dispatch events and Channels notifications); a global **Backend** (Spring Boot by default) and **Frontend** (React by default)
  selector, kept in the browser and in shareable links (`?backend=&frontend=`); adaptive examples (code fences marked `tech="..."`
  that must cover every technology of their axis, or say why one does not apply) in the testing, runtimes, first microservice,
  frontend frameworks, authorization and native Dispatch pages. Without JavaScript and in the AI context every variant is listed.
- **Repository**: every generated artifact lives in `outputs/` (distribution, publication, snapshots, builds, evidence, reports,
  coverage, logs, temp), resolved by `support/scripts/lib/outputs.mjs` (`PSO_OUTPUTS_DIR`, per-run scratch directories);
  `node support/scripts/outputs.mjs status|clean|path`. The bundled dependencies are organized in `dependency/` (the native development kit by runtime with `kit.json`, the
  Node.js runtime, the launcher, an inventory with licences). The CLI package carries the kit in `@pso/cli/dependency/` with the same
  layout and still reads the former `sdk/<version>/` layout.
- **Repository root**: development resources live in `support/` (`scripts/`, `fixtures/`, `docs/`, `assets/`, `tools/`,
  `.signpath/`); the root keeps `packages/`, `dependency/`, `outputs/`, `support/`, `.github/` and the files tools and GitHub read
  there. The SDK sources moved into `dependency/` by runtime (`java/`, `dotnet/`, `php/`, `python/`). Generated workspaces and the
  public documentation URLs are unchanged.
- The PSO Java sources carry the development version `0.3.0-SNAPSHOT` (was `0.1.0-SNAPSHOT`): services generated from a framework
  checkout build against it; releases still set a fixed version (`0.3.0-rc.1`) on a temporary copy.
- In production, the native kits refuse an unauthenticated Dispatch like Node and Spring (`PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true`
  keeps a legacy installation running).
- The deployment agent is `0.3.0` (protocol 1 unchanged): static shells get the CSP style nonce, and a React-only microfrontend is
  refused in an Angular or Vue shell. A 0.2 agent keeps working with the 0.3 CLI; run `pso agent:upgrade` before publishing Angular
  shells to it.
- `pso test` replaces the previous per-service wrapper; its `--json` output is the canonical report (an object, no longer an array).
- The documentation renders Python, C# and PHP code blocks.

### Fixed
- Redis persistence on a remote host whose containers run as another user: a one-shot container (CHOWN only, no network, read-only)
  gives the volume to that user, and both mounts are `nocopy`, because Docker re-applies the image's ownership to an empty volume at
  every mount.
- Workers of Laravel and Django services have a liveness check (Compose 2.33 refuses `up --wait` with a disabled health check).

## 0.2.0-rc.8 — The edge answers for itself (2026-11-28)

Eighth release candidate of 0.2.0 (npm packages stay `0.2.0`; PSO Java is `0.2.0-rc.8`; rc.1 to rc.7 are kept for rollback).
**The Windows installer and the portable ZIP are not Authenticode-signed.**

### Fixed
- **The edge identified its software.** A plain HTTP request sent to the HTTPS port was answered with nginx's own page ("400 Bad
  Request — The plain HTTP request was sent to HTTPS port — nginx"), and every response carried `Server: nginx` (`server_tokens off`
  only hides the version). The edge now runs the framework's own image, built locally from the installed PSO (`pso-edge:<hash>`, never
  pulled: Alpine 3.24 pinned by digest, Alpine's nginx 1.30 and headers-more packages): no `Server`, `X-Powered-By`, `X-AspNet-Version`
  or `X-AspNetMvc-Version` header on any response, and none of nginx's built-in error pages.
- **Native error responses.** Every error the edge produces itself (400, 401, 403, 404, 405, 408, 411, 413, 414, 416, 421, 429, 431, 500,
  501, 502, 503, 504, 505; nginx's 494 to 497 mapped to 431 and 400) is answered from pages and RFC 9457 documents inside the image: an
  HTML page on a shell's host, `application/problem+json` on the API host, the same-origin `/api` path, `/channels` and the identity
  provider's protocol endpoints. The status is always kept. The orchestrator's and the identity provider's responses are never intercepted
  (Problem Details, `WWW-Authenticate`, `Retry-After`, `Allow`, `X-Correlation-ID` unchanged); only the shells' static servers are. The pages
  work with every application container stopped, carry no script, font, image or technology name, and are served under
  `default-src 'none'`. Unknown hosts get a sanitized 421, malformed requests a sanitized 400.
- **PSO Channels refused browsers behind the edge on any port but 443.** The edge forwarded `Host` without the external port, so the
  orchestrator's same-origin check failed for `https://<shell>:8443`; in `production` Channels had no allowed origins at all and refused to
  start. The edge now forwards the external authority (the matched host name and the environment's public port; never a value the client
  wrote) and the engine gives the orchestrator `PSO_CHANNELS_ALLOWED_ORIGINS` = the declared shells' exact origins (unless the application
  sets its own). Other origins, including forged `X-Forwarded-Host`/`Forwarded` headers, are still refused.
- **`pso channels:enable` on the orchestrator generated code that did not compile** when Dispatch was not installed (its Dispatch consumer
  imports `@pso/dispatch`). The orchestrator's side of Channels is that consumer, so the command now refuses, before writing anything
  (also with `--dry-run`), until the orchestrator has a Dispatch provider, and names the command to run. Spring services are unchanged.
- The edge's access log no longer records query strings (an OIDC callback's `code` and `state`), and records the id returned to the
  client as `X-Correlation-ID`.

### Added
- Every `docker compose up` that starts the edge (docker:up, docker:restart --recreate, deploy --env, Studio) first ensures the edge image
  and has nginx test the configuration with the real mounts: a rejected configuration is never started. Remote deployments transfer the
  edge image and run `nginx -t` on the host before the release starts. Deployment bundles name the image as a prerequisite.
- `pso infra:validate --probe` checks that plain HTTP on the TLS port and unknown hosts are answered without disclosure.
- Distribution guards: the edge resources are in `@pso/infra`'s `files`, the installer allowlist (`dist.config.json`) and the distribution
  policy (`A-infra-edge`); a test fails when any of them is missing.

- The edge image checks itself at build time (nginx branch, `nginx -t`) and records its exact package builds.

### Compatibility
- Existing workspaces adopt it through the normal lifecycle: `pso infra:apply` (or the next `pso docker:up` in development) updates
  `edge.conf` and the compose file, `pso docker:up` re-creates the edge. FEIs and MEIs are not regenerated; nothing is written into a
  workspace except the regenerated configuration. A hand-edited `edge.conf` stays drift and is never overwritten silently.
- `docker.images.nginx` no longer applies to the edge (the shells and the pso-dev key server still use it). The first start after an update
  builds the edge image once (network access to Docker Hub and Alpine's repository).
- Not covered: TLS handshake failures, HTTP/2 protocol errors and slow request headers end without an HTTP response; an existing nginx
  managed by the PSO agent keeps its own `Server` header and error pages; anything in front of the edge.

## 0.2.0-rc.7 — The native infrastructure runs on its own (2026-11-26)

Seventh release candidate of 0.2.0 (npm packages stay `0.2.0`; PSO Java is `0.2.0-rc.7`; rc.1 to rc.6 are kept for rollback).
**The Windows installer is not Authenticode-signed.** Five defects found while moving a real consumer application to 0.2 are fixed in
the framework, so an application no longer needs scripts or hand-made configuration to work around them.

### Fixed
- **D1** `pso docker:build --vendor` and `pso docker:up --vendor` never refreshed an existing `vendor/maven` or `vendor/pso`: a workspace
  moved to a new release kept building against the artifacts of the old one (the Maven build failed with `dependencies.dependency.version
  ... is missing`, or an npm image silently kept old framework code). Vendor directories now carry a manifest (`pso-vendor.json`: the
  release and the SHA-256 of every file); every build checks it. `--vendor` replaces an outdated, corrupt or unverified copy atomically and
  leaves a current one alone; without `--vendor` the build stops with `PSO_VENDOR_OUTDATED` / `PSO_VENDOR_CORRUPT` and the reason. Other
  groups kept in `vendor/maven` are preserved. Deleting a vendor directory by hand is never needed.
- **D2** With the `pso-dev` identity the edge served the public keys but waited for the orchestrator, which needed those keys to start:
  neither came up (`PSO_SEC_INIT ... jwks_dns`). The keys are now served by their own container, `idp` (a static TLS key server with no
  dependency), that the services, the orchestrator and the edge wait for. The container graph has no cycle (checked by the tests).
- **D3** The topology had no Redis and no way to give a service the application's own settings. New in `pso.infra.json`: `redis`
  (provisioned only where declared: private network, password, persistent volume, health check; each client receives the address in the
  variables it names), `services.<name>.environment` (plain values and `secret://` references), `volumes`, `replicas`,
  `healthcheck.startPeriod`, and per environment `environments.<env>.services` and `environments.<env>.redis`. A Node service reads its
  mounted secrets through `PSO_SECRET_FILES`. A disabled Dispatch no longer refuses to start because a `${env:...}` reference it would use
  (`REDIS_URL`) is unset.
- **D4** Spring services were told to fetch the keys from `https://edge:8443` but were placed only on the internal network, where `edge`
  does not exist: every authenticated request answered 500. They now fetch them from `https://idp:8443` on that network (TLS verified, the
  key host bound explicitly through `PSO_JWT_JWKS_TRUSTED_HOSTS`).
- **D5** With `pso.infra.json`, `pso dev` filled every variable a process left unset from `.infra/env/<env>/<service>.env`, so an
  application that selects its own key source (`PSO_JWT_PUBLIC_KEY_FILE`) also received the infrastructure's `PSO_JWT_JWKS_URI` and could
  not start (`PSO_SEC_KEY_CONFLICT`). The identity settings are now applied as one group or not at all; `services.<name>.authentication:
  "application"` states it in the contract; `pso dev:env` shows the source of every variable and what was not applied and why (no value
  is shown). A conflict the application creates itself is still refused.

### Added
- `pso dev:env [--service] [--env]`.
- `pso dev --with-dependencies` also starts the pso-dev key server and Redis on loopback, so process mode works with the pso-dev identity.
- The container health check of a service probes the health path the workspace declares.

### Compatibility
- Existing workspaces keep their contracts: every new member is optional. `pso infra:apply` (or the first `pso docker:up` of a development
  environment) adds the key server's certificate and configuration and updates the compose file, the edge configuration and the process
  environments; running containers that changed are re-created by `pso docker:up`.
- A vendor directory written by an earlier PSO is reported as unverified and gets a manifest at the next `--vendor` build.
- The names `redis` (container) and `redis-password`, `redis-url` (secrets) are reserved.
- Not changed: Redis is reached over the private network with a password, not TLS.

## 0.2.0-rc.6 — Sign-in mode of a FEI per environment (2026-11-25)

Sixth release candidate of 0.2.0 (npm packages stay `0.2.0`; PSO Java is `0.2.0-rc.6`; rc.1 to rc.5 are kept for rollback).
**The Windows installer is not Authenticode-signed.**

### Fixed
- `pso frontend:config --env <name>` was rejected as an unknown option although the command recommended it. It is now accepted, takes
  `--fei` when the workspace has several shells, and records the sign-in mode as `environments.<env>.frontends.<fei>.auth` in
  `pso.infra.json`; the infrastructure engine re-renders that FEI's site configuration, so `infra:apply`, `docker:up` and
  `frontend:publish` keep it. Other FEIs and environments are unchanged. OIDC, API-path and signature options stay with `--site`.
- A shell honours a runtime `auth: none`: it opens without sign-in (before, it showed a login page that could not sign in).
- In a shell without sign-in, a page that requires scopes answers "Access denied" instead of opening.
- Generated FEI and MEI templates: an anonymous shell shows its full layout without user or sign-out, and "Signed in as" is only shown
  with a session (new projects only).

### Unchanged
- The orchestrator and the services keep enforcing every protected route (`401` without a token).

## 0.2.0-rc.5 — Mandatory workspace organization (2026-11-25)

Fifth release candidate of 0.2.0 (npm packages stay `0.2.0`; PSO Java is `0.2.0-rc.5`; rc.1 to rc.4 are kept for rollback).
**The Windows installer is not Authenticode-signed.**

### Changed
- `pso create workspace` creates the standard workspace layout: `.infra/` (only its ignore rule; nothing is provisioned before
  `pso infra:init`), `orchestrators/`, `services/`, `frontends/`, `frontends/modules/`, `shared/`, `docs/`, `tests/`,
  `pso.workspace.json` and a `README.md` that describes it.
- The generators place projects there: `pso create orchestrator` → `orchestrators/<name>`, `pso create service` → `services/<name>`,
  `pso create fei` → `frontends/fei-<name>`, `pso create mei` → `frontends/modules/mei-<name>`. The path is registered in
  `pso.workspace.json`, which every command reads. The internal structures (modular orchestrator, layered Java service) are unchanged.
- The orchestrator contract the frontends are generated from is kept in `shared/contracts/` in a standard workspace.
- One module of `@pso/core` (`layout.ts`) decides every project location.

### Compatibility
- Existing (flat) workspaces keep working unchanged: new projects follow the existing ones, a workspace never mixes both layouts, and
  PSO never moves a project directory. `pso create workspace <name> --layout flat` still creates the 0.1 layout.
- `pso structure:inspect` reports the workspace layout and, for a flat workspace, the directory moves to the standard layout
  (inspection only).

## 0.2.0-rc.4 — First public release (2026-11-25)

Fourth release candidate of 0.2.0 and the first one published publicly, built from the public source repository
(https://github.com/DevMboo/pso-web-framework) under the Apache License 2.0. npm packages stay `0.2.0`; PSO Java is `0.2.0-rc.4`.
rc.1 to rc.3 are kept unchanged for rollback. **The Windows installer is not Authenticode-signed** (see the code signing policy).

### Added
- `pso frontend:build --signer <name>` signs microfrontend release manifests with a local signer of `pso signer:generate`: the private
  key stays in the protected credential store and its use is audited. `pso frontend:config --trust-signer <name>` makes a shell trust it.

### Fixed
- Studio's Cloud → Signing tab requested an icon that does not exist (`file-signature`, renamed upstream); it now uses `file-pen-line`.
- The capability list that the documentation and the AI contexts read still called release-signature verification, the Java dependency
  scan, the systemd driver and static frontend deployment "not implemented", and the cloud pages said no external validation had been
  performed. Both are corrected, and the parity test now fails if those claims return.
- The SignPath release workflow verified the bundled `node.exe` against the wrong publisher name (it is signed by the OpenJS Foundation).

### Verified (previously implemented but never run)
- The Linux Secret Service credential provider, against a real gnome-keyring in a Linux container.
- The Java dependency scan, with the real OSV-Scanner 2.2.4 against the live osv.dev database (Log4Shell is blocked).
- Studio's Signing tab in a real browser (signer creation, trust list, typed confirmation, accessibility in both themes).

### Repository
- Dependabot version updates cover the maintained framework (root npm workspace, `pso-java`, GitHub Actions); test fixtures are left
  out. Dependabot alerts and security updates still cover every manifest.
- The SignPath workflow runs only for final version tags and only once the repository variable `PSO_SIGNPATH_ENABLED` is `true`:
  release-candidate tags never start it.

## 0.2.0-rc.3 — Structural corrections of the Java event generators (2026-11-25)

Third release candidate of the unpublished 0.2.0 (npm packages stay `0.2.0`; rc.1 and rc.2 artifacts are kept unchanged for rollback).
PSO Java is released as `0.2.0-rc.3` (same sources as rc.2) and the CLI generates services for exactly that version.

### Fixed
- In a layered Spring service, `pso make:event`, `make:listener`, `make:dispatch-event` and `make:dispatch-handler` write their classes
  to `application/event/` (package `<base>.application.event`) instead of the 0.1 package `events/`, which `pso validate` refused.
- `pso make:notifier` (the Java side of Channels) writes its event record to `application/event/` and the notifier to
  `application/service/` in a layered service.
- 0.1 services are unchanged: the same commands still write to `events/` (and `application/` for the notifier). A project that mixes
  both conventions is refused before anything is written.

### Documentation
- The known limitation of rc.2 about the event generators is removed; Dispatch, Channels, generator and project-structure pages and
  the AI guidance show the layered packages. The `spring-outbox` example is marked as 0.1 compatibility material.

## 0.2.0-rc.2 — Application structure standard and reference CRUD (2026-11-24)

Second release candidate of the unpublished 0.2.0 (rc.1 artifacts are kept unchanged). Structure guide:
`packages/cli/docs/architecture/overview.md`; 0.1 projects: `packages/cli/docs/architecture/structure-migration.md`.

### Added
- **Official application structures.** Orchestrator: `src/.app/{configs,contracts,filters,guards,middlewares,interceptors,decorators}`, `src/modules/<module>/` with `MODULE.pso.ts`, `routes/ROUTES.pso.ts`, `controllers/`, `services/`, `providers/`, `contracts/`, `dto/request|response/`, `mappers/`, and `src/shared/`. Spring service (layered): `application/{rest,service,dto/request,dto/response,mapper}`, `infrastructure/{entity,persistence,config,security,filter,client}`, `shared/{exception,validation,constant}`. Java has no providers, modules or `.app`.
- Structure detection in core, the runtime, `pso validate`, Studio and every generator (`modular` / `layered` / `legacy`, optional `structure` in `pso.workspace.json`); a project that mixes structures is refused (`PSO_STRUCTURE_MIXED`).
- **Reference Product CRUD** generated by `pso create service` and `pso create orchestrator` (`--template crud`, the default; `--template empty` without it): UUID, unique SKU, BigDecimal price, UTC timestamps; Flyway migration with constraints and indexes, Hibernate `validate`, database-level pagination / sorting / filtering, 201 + `Location`, 204, RFC 9457 problems (400/401/403/404/409, duplicate SKU also under concurrency), scopes `products:read` / `products:write`, a public `GET /products/options`; the orchestrator module calls the service by name with the caller's token; generated tests (embedded PostgreSQL, real JWTs).
- **Binding** of an orchestrator CRUD module to the service that serves its path (no name assumed): automatic at `create`, rebound when the service is created later, `pso crud:bind <module> --to <service>`, warning `PSO_CRUD_UNBOUND`, `--crud-service` when several services qualify.
- Generators: `make:crud` (complete resource in both projects, `--fields` DSL), `make:interceptor`, `make:decorator`, `make:entity`, `make:request`, `make:response`, `make:exception`, `make:client`; module forms of `make:mapper` and `make:contract`; `make:dto --response`.
- `pso structure:inspect`: read-only migration plan of a 0.1 project (moves, import / package / registration updates, decisions).
- Runtime: interceptors (`interceptors: [...]` on routes), `created()`, `noContent()`, `withStatus()`, `HttpError(status, kind, { detail, errors })`, the `conflict` problem kind (TypeScript and Java, `PsoProblemException`), a start-up warning for routes whose services are not registered.
- Studio: the orchestrator's `docs/api/*.collection.json` reference requests (no credentials; sent with the development user), orchestrator and direct-service requests told apart.
- Documentation: "Application Architecture" section (overview, orchestrator, Java service, reference CRUD, generators, structure migration), rewritten first-application and multiple-services tutorials, AI-context scopes updated.

### Changed (review when upgrading)
- `pso create service` and `pso create orchestrator` create the official structure with the reference CRUD by default; `--structure legacy` creates the 0.1 layout (with `--template empty`). Existing projects are not changed.
- A layered service gets `spring.jpa.hibernate.ddl-auto: validate`, UTC JDBC time zone, a Hikari pool size and `spring.jackson.deserialization.fail-on-unknown-properties: true`; 0.1 services keep their previous configuration byte for byte.
- `routes:inspect`, `security:policy` and `graph` show the services an action route declares (`metadata.services`) and mark routes the orchestrator answers itself.

## 0.2.0 — Cloud development ecosystem (2026-11-24)

The developer declares what the application needs; PSO resolves how resources are configured, secured, run, validated and deployed.
Migration guide: `packages/cli/docs/infrastructure/migration.md` (`pso workspace:migrate`).

### Added
- **Infrastructure engine** (`@pso/infra`, new package): declarative contract `pso.infra.json` (environments, hosts, TLS source, secret provider, identity provider, mutual TLS, container limits) and the managed `.infra/` directory. Discovery, resource graph, read-only inspection, plan, idempotent apply with atomic writes, a journal for interrupted runs, a lock, provisioning state with ownership and file hashes, drift detection and repair with backups, explicit rotation, live validation probes.
- **Security material**: development certificate authority per environment, one certificate per container with the names its clients verify, mutual-TLS client identity of the orchestrator, generated development secrets, Keycloak realm (one OIDC client per shell, redirect URIs and web origins derived from hosts, audience and scope mappers, development users), pso-dev signing key and JWKS. Production material is supplied and verified, never generated.
- **Container engine**: generated Compose topology (edge nginx, one static container per shell, orchestrator, services, one database per service, Keycloak), dependency-ordered start with health waiting, port preflight, internal/edge networks, persistent volumes, file-mounted secrets, log rotation, resource limits, selective restart and safe cleanup.
- **CLI**: `infra:init|plan|apply|repair|rotate|validate|inspect|status|hosts|token`, `docker:plan|up|down|restart|ps|logs|inspect` (and an engine-aware `docker:build`), `workspace:migrate`, `deploy --env [--dry-run]`, `deploy:plan --env`, `rollback --env`, `dev --docker|--service|--with-dependencies|--fei|--env`, `frontend:build|publish|rollback|releases --env`, `fei:register --fei|--public`, `fei:unregister --fei`, `frontend:dev --fei`, `frontend:config --fei`, `studio --ops`.
- **Multiple FEIs per workspace**, each with its own port, host, base path, authentication, OIDC client, microfrontends, runtime configuration, site and publication lifecycle; collisions (ports, hosts, base paths, MEI ownership) are errors.
- **Studio**: Infrastructure, Containers, Hosts, Certificates, Deployment and API Client areas; operations behind `--ops` with typed confirmations. The API Client sends real requests to declared targets only (no proxy), with development-user tokens, file uploads, cancellation, timeouts, masked history and collections.
- **Automatic reconciliation** after `create service|orchestrator|fei|mei`, `fei:register`, `fei:unregister`.
- **Orchestrator inbound TLS**: `PSO_HTTP_TLS_CERT_FILE`, `PSO_HTTP_TLS_KEY_FILE`, `PSO_HTTP_TLS_CLIENT_CA_FILE`.
- Documentation section "Infrastructure (0.2)" (11 pages), "Several shells" page, AI-context scope `infrastructure`.
- Reference workspace `fixtures/pso-reference` and its generator and validation scripts (`scripts/reference/`).
- **Spring security migration** in `pso workspace:migrate`: adds only the missing `PUBLIC` rules for declared public routes (dry run, backups, custom rules kept, conflicts and ambiguous patterns reported, idempotent; also runs on already-migrated workspaces).
- **Identity provider reconciliation** (`pso infra:identity`): the running Keycloak realm is compared and updated through the administration API (FEI clients, redirect URIs, web origins, roles, mappers, development users) for objects marked `pso.managed` only; sensitive changes need `--yes`, removals `--prune`; users, credentials, sessions, secrets and the realm are never reset. Routine changes are applied live after `create fei` / `fei:register` in development.
- **Remote Linux hosts over SSH**: `deploy.target: "ssh"` environments; `host:inspect`, `host:check`, `deploy:status`, `deploy:logs`, `deploy:unlock`; verified transfer (checksums on the host), image transfer by layer identity without a registry, per-environment lock, health-gated activation, automatic rollback of a failing release, `rollback --env`, volumes kept. Studio "Remote hosts" area with typed confirmations. Pinned host keys only; credentials stay in the protected credential store.
- `infra:init --users name[:scope+scope]` (default: every declared scope) and `--mtls`; `create mei --register [--public | --scopes]`; `frontend:publish --all --env`.
- Installation maintenance commands (`setup`, `integrity`, `repair`, `update`, `uninstall`) run through their own entry point and keep working when another part of the installation is damaged; an installed `pso` uses its own installation when neither `--root` nor `PSO_HOME` is given.

### Changed (review when upgrading)
- A workspace may contain several FEIs (`LoadedFrontends.feis`; `fei` remains for a single shell).
- Contradictory route security is an error: `PSO_FEI_AUTH_CONTRADICTION`, `PSO_ROUTE_PUBLIC_SCOPES`, `PSO_ROUTE_PUBLIC_AMBIGUOUS`, `PSO_ROUTE_PUBLIC_MEI` (meta spelling); warning `PSO_FEI_PUBLIC_PATH_UNROUTED`.
- `fei:register --scopes` keeps the MEI's `security.scopes` in sync.
- `make:resource --public` also declares the PUBLIC rule in the Spring service (`pso.security.rules`).
- `docker:build` uses the 0.2 topology when `pso.infra.json` exists; without it the 0.1 behaviour is unchanged.
- Shared-singleton ranges of vendored framework packages follow the installed version.

### Fixed
- False warning "controller file ignored" for kebab-case module names.
- `make:resource --public` produced a route that the service still answered with 401.
- After a FEI was added to a running environment, the edge kept serving its old certificate and nginx configuration (files replaced atomically are not seen by a running container): `docker:up` now re-creates the containers whose mounted generated configuration changed after they started (never Keycloak for a realm file change).
- Host key discovery (`connection:add`, Cloud and remote hosts) failed on Windows with OpenSSH for Windows 9.5 against OpenSSH 9.x/10.x servers (its `ssh-keyscan` proposes a key exchange it cannot perform); the candidates are now collected through `ssh` itself into a throw-away file when `ssh-keyscan` returns nothing. Nothing is pinned without the approved fingerprint.
- Kafka: publishing to a topic another instance had just created could fail with `UNKNOWN_TOPIC_OR_PARTITION`; those not-written errors are now retried briefly.
- Installed distribution: `pso` was not found in Git Bash (only `bin\pso.cmd` existed); the installer and portable ZIP now also write a POSIX launcher `bin/pso`.
- `pso repair` could not start when a file of a module the CLI loads at start (for example `@pso/infra`) was damaged.
- The Windows uninstaller removed empty entries (such as a trailing `;`) from the user's PATH; it now restores the value exactly.
- Edge forwards the public host and port, so OIDC discovery behind a non-default HTTPS port names the right endpoints.

### Compatibility
- 0.1 workspaces run unchanged; the engine is adopted with `pso workspace:migrate`, which reuses existing development certificates and keys.
- Java artifacts (`com.pso:*`) are unchanged in this release.
- Distribution: the Windows installer and portable ZIP upgrade a 0.1.x installation in place (0.1.x kept for `pso update rollback`). Neither the installer (Authenticode) nor the npm artifacts carry an official release signature in this release candidate; see `packages/cli/docs/infrastructure/release-integrity-and-signing.md`.
