---
title: Prepare a production deployment
description: Check, test and build a workspace in any backend (Spring Boot, ASP.NET Core, Laravel, FastAPI, Django), see what each build produces and what goes into each image, plan a production environment, and activate, verify and roll back a native release - with real output of every step.
order: 8
status: implemented
keywords: [tutorial, deployment, build, release, rollback, production, artifacts, image, Dockerfile, deploy:plan, spring boot, asp.net core, laravel, fastapi, django]
related: [operations/containers/build-and-deploy, operations/containers/docker, operations/containers/deployment, operations/servers/remote-hosts, operations/ci/ci-cd, security/checklist]
---
> [!STATUS]
> **By design:** the native target places artifacts and switches the active release; starting the processes is your service manager's job. PSO generates Kubernetes, ECS, Container Apps and Cloud Run descriptors but never applies them ([Native builds and deployment](/operations/containers/build-and-deploy)).
>
> **Distribution:** image builds need the PSO packages vendored into the projects (`pso docker:up --vendor` or `pso docker:init --vendor`) or in a repository the build can reach.

This tutorial takes the workspace of [Connect multiple services](/tutorials/multiple-services) (`catalog`, `orders`, `gateway`) from
"it runs on my machine" to a release you can deploy, check and undo. Pick your backend with the selector at the top of the page: what
`pso build` produces, and what the production image contains, depend on it.

PSO deploys in two ways. Choose before you start:

| | Environment deployment (`pso deploy --env production`) | Native target (`pso deploy --target native`) |
|---|---|---|
| what is deployed | one image per project, built from its `Dockerfile`, plus the generated configuration | the artifacts of `pso build`, copied into a release directory |
| backends | every backend | Spring Boot (the jar) and Node projects (the `npm pack` tarball) |
| who starts the processes | PSO (Docker target, SSH host) or the operator (bundle target) | your service manager (systemd, a Windows service, ...) |
| verification and rollback | through the edge, automatic; `pso rollback --env` | `--health-url`, automatic; `pso rollback --dir` |
| described in | [deployment](/operations/containers/deployment), [remote hosts](/operations/servers/remote-hosts) | [native builds and deployment](/operations/containers/build-and-deploy) |

```flow title="From source to a running release"
[check] pso validate -> pso security:check --env production # declarations and production settings
[test] pso test -> pso build # every project with its own runner, then its artifact
[plan] pso deploy:plan --env production -> operator # read what will change; nothing changes yet
[apply] pso deploy --env production --yes -> health through the edge # automatic rollback if it fails
```

## 1. Check

```bash
pso validate
pso config:validate
pso security:check --env production
```

Run the security check for the environment you deploy, in the shell (or pipeline step) that has the production variables. Without
them it fails, and says so:

```text evidence="verified"
$ pso security:check --env production
environment: production
  catalog: configuration from the process environment only (environment files are not read for production)
  orders: configuration from the process environment only (environment files are not read for production)
  gateway: configuration from the process environment only (environment files are not read for production)
HIGH     SEC005 orchestrators/gateway
         jwt guard is used but security.authentication.issuer, security.authentication.audience, a key source (security.authentication.jwks.uri or security.authentication.publicKey.file) is not configured for "production"; the orchestrator will refuse to start
         fix: Declare security.authentication.* in pso.config.json, or set the PSO_JWT_* variables in the production environment (environment files are not read for production); the legacy security.jwt.* keys are still read
```

For production, `.env` files are not read: values come from the real environment of the process, so a developer's file can never end
up in a release. Set `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE` and `PSO_JWT_JWKS_URI` there and run the check again
([security checklist](/security/checklist)).

## 2. Test and build

```bash
pso test
pso build
```

`pso test` runs every project with its own runner ([diagnose a local workspace](/tutorials/local-debugging#4-the-code) shows the
output of each). `pso build` validates the workspace again, then builds each project with its framework's tools and records the result
with a SHA-256 checksum in `.infra/work/artifacts/manifest.json`:

```text tech="spring" evidence="verified"
$ pso build --service catalog
[catalog] mvnw package
catalog          catalog-0.1.0.jar  63023773 bytes  sha256:dfaffa1c5603
```

```text tech="dotnet" evidence="verified"
$ pso build --service catalog
[catalog] ASP.NET Core (.NET 10 LTS): dotnet tool restore && dotnet restore && dotnet build -c Release --no-restore -nologo -v q (in mcr.microsoft.com/dotnet/sdk:10.0.404-noble)
catalog          src/Catalog/packages.lock.json  15714 bytes  sha256:aacc3d105d6b
```

```text tech="laravel" evidence="verified"
$ pso build --service catalog
[catalog] Laravel 13 (PHP 8.4): composer install --no-interaction --no-progress && composer install --no-dev --dry-run --no-interaction && php artisan route:list --json (in pso-toolchain-php:c47ad8ca9f28e5bc)
catalog          composer.lock  338323 bytes  sha256:6676e28efc0c
```

```text tech="fastapi" evidence="verified"
$ pso build --service catalog
[catalog] FastAPI (Python 3.13): uv sync --locked && uv run python -m compileall -q app
catalog          uv.lock  103272 bytes  sha256:73ad1e21bf40
```

```text tech="django" evidence="verified"
$ pso build --service catalog
[catalog] Django 5.2 LTS (Python 3.13): uv sync --locked && uv run python manage.py check --deploy --fail-level ERROR --settings config.test_settings
catalog          uv.lock  77546 bytes  sha256:6f6d44a7637b
```

What each build does, and what it records:

| Backend | What `pso build` runs | What fails the build | Recorded artifact |
|---|---|---|---|
| Spring Boot | `mvnw -DskipTests package` | a compile error | the executable jar, copied to `.infra/work/artifacts/catalog/` |
| ASP.NET Core | `dotnet restore` (locked), `dotnet build -c Release` | a compile error, a dependency outside `packages.lock.json` | `packages.lock.json`: the release is the image |
| Laravel | `composer install`, a `--no-dev` dry run, `php artisan route:list` | a dependency that does not resolve, a route file that does not load | `composer.lock`: the release is the image |
| FastAPI | `uv sync --locked`, `compileall` | a syntax error, a lock that does not match `pyproject.toml` | `uv.lock`: the release is the image |
| Django | `uv sync --locked`, `manage.py check --deploy` | a deployment check at level `ERROR` | `uv.lock`: the release is the image |

A Spring Boot jar is a complete program: copy it and run it with Java. An ASP.NET Core, Laravel, FastAPI or Django service is its
source plus the locked dependencies, so its deployable form is its container image; `pso build` proves the image will build from
exactly these locked versions and records the lock with its checksum. The manifest of the Spring Boot run:

```json title=".infra/work/artifacts/manifest.json"
[
  {
    "service": "catalog",
    "runtime": "spring-boot",
    "file": "catalog-0.1.0.jar",
    "sha256": "dfaffa1c560394a1ede8188e420ac92f7a3000a39690ac07cea073050c3d10b8",
    "bytes": 63023773
  }
]
```

## 3. What goes into the image

Each service's `Dockerfile` is generated with the service (Spring Boot: by `pso docker:init` or the first `pso docker:up`). They follow
one pattern: a build stage with the framework's tools, a small runtime stage without them, a non-root user, the production setting
on, and a single process. These are the generated files, comments removed:

```dockerfile tech="spring" title="services/catalog/Dockerfile"
FROM eclipse-temurin:21-jdk AS build
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY .mvn .mvn
COPY mvnw pom.xml ./
COPY vendor/maven /root/.m2/repository
RUN chmod +x mvnw && ./mvnw -B -ntp dependency:go-offline
COPY src src
RUN ./mvnw -B -ntp -DskipTests package
FROM eclipse-temurin:21-jre
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build /build/target/*.jar app.jar
USER 10001
ENV JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=75 SPRING_PROFILES_ACTIVE=prod
EXPOSE 8081
HEALTHCHECK --interval=10s --timeout=3s --start-period=40s --retries=6 CMD curl -fsS "http://127.0.0.1:${PORT:-8081}/actuator/health" >/dev/null || exit 1
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
```

```dockerfile tech="dotnet" title="services/catalog/Dockerfile"
FROM mcr.microsoft.com/dotnet/sdk:10.0.404-noble AS build
WORKDIR /src
COPY global.json nuget.config Directory.Build.props Directory.Packages.props Catalog.slnx ./
COPY .pso/vendor/nuget .pso/vendor/nuget
COPY src/Catalog/Catalog.csproj src/Catalog/packages.lock.json* src/Catalog/
RUN dotnet restore src/Catalog/Catalog.csproj --locked-mode
COPY src src
RUN dotnet publish src/Catalog/Catalog.csproj -c Release --no-restore -o /app /p:UseAppHost=false
FROM mcr.microsoft.com/dotnet/aspnet:10.0.15-noble
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app .
USER $APP_UID
ENV ASPNETCORE_URLS= DOTNET_RUNNING_IN_CONTAINER=true PSO_ENV=production
EXPOSE 8081
ENTRYPOINT ["dotnet", "Catalog.dll"]
```

```dockerfile tech="laravel" title="services/catalog/Dockerfile"
FROM dunglas/frankenphp:1.14.0-php8.4.28-trixie AS base
RUN install-php-extensions pdo_pgsql pcntl sockets rdkafka opcache zip \
 && apt-get update && apt-get install -y --no-install-recommends curl libcap2-bin && rm -rf /var/lib/apt/lists/* \
 && setcap -r /usr/local/bin/frankenphp
FROM base AS build
COPY --from=composer:2.11.3 /usr/bin/composer /usr/bin/composer
WORKDIR /app
COPY composer.json composer.lock ./
COPY .pso/vendor/composer .pso/vendor/composer
RUN composer install --no-dev --no-interaction --no-progress --prefer-dist --no-scripts --no-autoloader
COPY . .
RUN composer dump-autoload --no-dev --optimize --classmap-authoritative && rm -rf .pso tests
FROM base
RUN groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build --chown=10001:10001 /app /app
ENV PSO_ENV=production LOG_CHANNEL=pso APP_ENV=production XDG_CONFIG_HOME=/tmp XDG_DATA_HOME=/tmp
USER 10001
EXPOSE 8081
CMD ["sh", "-c", "php artisan migrate --force && exec php artisan pso:serve"]
```

```dockerfile tech="fastapi" title="services/catalog/Dockerfile"
FROM ghcr.io/astral-sh/uv:0.13.10 AS uv
FROM python:3.13.18-slim-trixie AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY .pso/vendor/python .pso/vendor/python
RUN uv sync --locked --no-dev --no-install-project
COPY app app
COPY migrations migrations
COPY alembic.ini ./
COPY dispatch dispatch
FROM python:3.13.18-slim-trixie
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build /app /app
ENV PATH="/app/.venv/bin:$PATH" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PSO_ENV=production
USER 10001
EXPOSE 8081
CMD ["sh", "-c", "alembic upgrade head && exec python -m pso_fastapi.serve app.main:app"]
```

```dockerfile tech="django" title="services/catalog/Dockerfile"
FROM ghcr.io/astral-sh/uv:0.13.10 AS uv
FROM python:3.13.18-slim-trixie AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY .pso/vendor/python .pso/vendor/python
RUN uv sync --locked --no-dev --no-install-project
COPY manage.py ./
COPY config config
COPY products products
COPY dispatch dispatch
FROM python:3.13.18-slim-trixie
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build /app /app
ENV PATH="/app/.venv/bin:$PATH" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DJANGO_SETTINGS_MODULE=config.settings PSO_ENV=production
USER 10001
EXPOSE 8081
CMD ["sh", "-c", "python manage.py migrate --noinput && exec python -m pso_django.serve config.wsgi:application"]
```

| | Spring Boot | ASP.NET Core | Laravel | FastAPI | Django |
|---|---|---|---|---|---|
| runtime image | `eclipse-temurin:21-jre` | `dotnet/aspnet:10.0` | `frankenphp` (PHP 8.4) | `python:3.13-slim` | `python:3.13-slim` |
| production switch | `SPRING_PROFILES_ACTIVE=prod` | `PSO_ENV=production` | `PSO_ENV`, `APP_ENV=production` | `PSO_ENV=production` | `PSO_ENV=production` |
| server | embedded Tomcat | Kestrel | FrankenPHP (`pso:serve`) | Uvicorn (`pso_fastapi.serve`) | `pso_django.serve` (WSGI) |
| migrations | Flyway, inside the application at start | EF Core migrations, applied by the service | `artisan migrate --force` before the server | `alembic upgrade head` before the server | `manage.py migrate` before the server |
| user | `10001` | `$APP_UID` of the image | `10001` | `10001` | `10001` |
| development dependencies | not in the jar | not published | `--no-dev`, tests removed | `--no-dev` | `--no-dev` |

The `.pso/vendor` and `vendor/maven` folders hold the PSO packages the build needs. Until the PSO packages are published, keep them
in the repository the image is built from ([Docker](/operations/containers/docker)).

## 4. Plan the production environment

Studio's **Deployment** page shows the plan of an environment and what blocks it, without deploying anything; deployments run from the
CLI. This is the plan of the local environment of the first application:

![PSO Studio Deployment page: the plan of local (development) to docker in five steps (build two service images, record the release, start in dependency order and wait for health, verify through the edge, roll back on a failed verification), no blocker, and the pso deploy commands](@/assets/screenshots/tutorial-deployment.png)

*PSO Studio, Deployment page. Choose the environment at the top right; `pso deploy:plan` prints the same plan in the terminal.*

A production environment is one more entry of `pso.infra.json`. Its certificates and secrets are the operator's, on the deployment
host: the declaration says where they are, never what they contain.

```json title="pso.infra.json (environments.production)"
{
  "production": {
    "kind": "production",
    "domain": "shop.example.com",
    "runtime": "docker",
    "httpsPort": 443,
    "tls": { "source": "external", "dir": "./ops/production/tls" },
    "secrets": { "provider": "file", "dir": "/run/pso-production-secrets" },
    "dns": { "provider": "external" },
    "deploy": { "target": "bundle" }
  }
}
```

`deploy.target` decides who applies it: `docker` on this machine, `ssh` on a Linux host PSO reaches over SSH
([remote hosts](/operations/servers/remote-hosts)), or `bundle`, a reviewable bundle an operator applies. The plan is the same for every
backend, because what it deploys are images:

```text evidence="verified"
$ pso deploy:plan --env production
deployment of "production" (production) to bundle
  1. apply 3 infrastructure change(s) (configuration only)
  2. build 3 service image(s): shop-production-catalog:production, shop-production-orders:production, shop-production-gateway:production
  3. record the release: image ids and checksums of the generated configuration
  4. write a deployment bundle into .infra/deploy/production/bundles/<release>/ for the operator
  prerequisite: ca: the operator's certificate authority (./ops/production/tls/ca.crt) — ./ops/production/tls/ca.crt is not on this machine: it is supplied on the deployment host
  prerequisite: cert:edge: edge gateway: api.shop.example.com, auth.shop.example.com — ./ops/production/tls/edge/tls.crt is not on this machine: it is supplied on the deployment host
  prerequisite: cert:catalog: catalog: TLS — ./ops/production/tls/catalog/tls.crt is not on this machine: it is supplied on the deployment host
  prerequisite: cert:orders: orders: TLS — ./ops/production/tls/orders/tls.crt is not on this machine: it is supplied on the deployment host
  prerequisite: cert:gateway: gateway: inbound TLS from the edge — ./ops/production/tls/gateway/tls.crt is not on this machine: it is supplied on the deployment host
  prerequisite: cert:idp: identity provider (auth.shop.example.com) — ./ops/production/tls/idp/tls.crt is not on this machine: it is supplied on the deployment host
  prerequisite: secret:db-catalog: password of catalog's database — /run/pso-production-secrets is not on this machine: the secret is supplied on the deployment host
  prerequisite: secret:db-orders: password of orders's database — /run/pso-production-secrets is not on this machine: the secret is supplied on the deployment host
  prerequisite: secret:idp-admin: identity provider bootstrap administrator password — /run/pso-production-secrets is not on this machine: the secret is supplied on the deployment host
  prerequisite: DNS: api.shop.example.com must resolve to the deployment host (PSO does not create DNS records)
  prerequisite: DNS: auth.shop.example.com must resolve to the deployment host (PSO does not create DNS records)
  prerequisite: edge image pso-edge:d63c95d7e6549956: built by this PSO release (pso docker:up on a machine with Docker builds it), then copied to the target (docker save pso-edge:d63c95d7e6549956 | docker load); it is never pulled from a registry

Nothing has been changed.
```

Read the prerequisites as the operator's checklist: one certificate per container that serves TLS (the services talk to each other
over TLS in production too), one secret per database, the DNS names, and the edge image. Every one of them is verified on the target,
not here. `pso deploy --env production --yes` then builds the images, records the release and writes the bundle; with an `ssh` or
`docker` target it starts the containers, verifies the release through the edge and restores the previous one if the verification
fails.

## 5. A native release (Spring Boot)

The native target copies `pso build` artifacts into a release directory and switches the active release atomically. It is meant for
programs your service manager runs, such as a Spring Boot jar:

```text tech="spring" evidence="verified"
$ pso deploy:plan --target native --dir D:\apps\shop --release 1.0.0
error: Refusing to deploy a SNAPSHOT build:
 - catalog: the PSO artifacts are 0.3.0-SNAPSHOT (<pso.version>): a local development build of com.pso:*
hint: A release uses fixed versions: build the PSO artifacts with a release version (node support/scripts/release-maven.mjs) and set <pso.version> and the service <version> to fixed versions. For a development deployment pass --allow-snapshot

$ pso deploy:plan --target native --dir D:\apps\shop --release 1.0.0 --allow-snapshot
DEVELOPMENT DEPLOYMENT (--allow-snapshot): not a release, it contains SNAPSHOT versions
  - catalog: the PSO artifacts are 0.3.0-SNAPSHOT (<pso.version>): a local development build of com.pso:*
target:   native
release:  1.0.0+db82ab0f
previous: (none: first release, rollback unavailable)
into:     D:\apps\shop
steps:
  1. copy 1 artifact(s) to D:\apps\shop\releases\1.0.0+db82ab0f
  2. verify checksums
  3. switch current.json atomically
  artifact catalog/catalog-0.1.0.jar sha256:dfaffa1c5603

Nothing has been changed. Run `pso deploy` with the same options and --yes to apply.
```

```text tech="dotnet" unavailable
An ASP.NET Core service is deployed as its image: use the environment deployment of step 4. Its pso build records packages.lock.json, which is not a program a service manager can run, so pso deploy:plan --target native refuses the workspace and names the environment deployment.
```

```text tech="laravel" unavailable
A Laravel service is deployed as its image: use the environment deployment of step 4. Its pso build records composer.lock, which is not a program a service manager can run, so pso deploy:plan --target native refuses the workspace and names the environment deployment.
```

```text tech="fastapi" unavailable
A FastAPI service is deployed as its image: use the environment deployment of step 4. Its pso build records uv.lock, which is not a program a service manager can run, so pso deploy:plan --target native refuses the workspace and names the environment deployment.
```

```text tech="django" unavailable
A Django service is deployed as its image: use the environment deployment of step 4. Its pso build records uv.lock, which is not a program a service manager can run, so pso deploy:plan --target native refuses the workspace and names the environment deployment.
```

The first plan is refused on purpose: a release must not depend on a local development build of the PSO Java artifacts.
`--allow-snapshot` is for a development deployment only, and the plan says so in its first line. The release name carries a hash of
the artifacts (`1.0.0+db82ab0f`), so the same version number with different content is a different release.

Apply it, deploy a second version, and see what a failed health check does (a real run; `<dir>` stands for the release directory):

```text evidence="verified"
$ pso deploy --target native --dir <dir> --release 1.0.0 --allow-snapshot
Deployment requires explicit authorization. Review `pso deploy:plan`, then re-run with --yes.

$ pso deploy --target native --dir <dir> --release 1.0.0 --allow-snapshot --yes
activated 1.0.0+db82ab0f

$ pso deploy --target native --dir <dir> --release 1.0.1 --allow-snapshot --yes
activated 1.0.1+db82ab0f (previous: 1.0.0+db82ab0f)

$ pso deploy --target native --dir <dir> --release 1.0.2 --allow-snapshot --yes --health-url https://127.0.0.1:9/health --health-timeout 3
error: Health verification failed; rolled back to 1.0.1+db82ab0f
hint: The new release remains in releases/ for inspection

$ pso rollback --dir <dir> --yes
rolled back: 1.0.1+db82ab0f -> 1.0.0+db82ab0f
```

Without `--yes` nothing happens (exit code 3). The third deployment pointed `--health-url` at a port where nothing listens, so the
verification failed and `current.json` went back to `1.0.1`; the failed release stays on disk for inspection. `pso rollback` then
went one step further back. The directory afterwards:

```tree title="<dir> after the run above"
<dir>/
  current.json  # {"release": "1.0.0+db82ab0f", "previous": null, "rolledBackFrom": "1.0.1+db82ab0f"}
  releases/
    1.0.0+db82ab0f/
      release.json  # the artifacts of the release, with their checksums
      catalog/catalog-0.1.0.jar
    1.0.1+db82ab0f/
      release.json
      catalog/catalog-0.1.0.jar
    1.0.2+db82ab0f/  # failed verification: kept, never active
      release.json
      catalog/catalog-0.1.0.jar
```

Your service manager starts `releases/<current>/catalog/catalog-0.1.0.jar`, with the release named in `current.json`. Switching
`current.json` does not restart anything: restart the service after `deploy` and after `rollback`, and point `--health-url` at the
readiness endpoint of the process you restarted, so the verification checks the new release and not the old process.

## The Compose target

On a single machine with Docker, the Compose target builds and starts the generated `docker-compose.yml`. Its plan (nothing is
changed by `deploy:plan`):

```text evidence="verified"
$ pso deploy:plan --target compose
target:   compose
steps:
  1. docker compose build
  2. docker compose up -d --wait

Nothing has been changed. Run `pso deploy` with the same options and --yes to apply.
```

## A checklist for the day

1. CI is green: `pso validate`, `pso security:check --env production --strict`, `pso test`, `pso build`.
2. You read the `pso deploy:plan` output, and the release is the one you intend.
3. Production values are in the environment of the processes, not in files ([environment configuration](/operations/local/environment-configuration)).
4. Every prerequisite of the plan is on the deployment host: certificates, secrets, DNS, the edge image.
5. You know the rollback command and who runs it: `pso rollback --env production --yes` or `pso rollback --dir <dir> --yes`.
6. After activation you checked readiness and a real request, not only the switch.

## Managed platforms

PSO can generate hardened descriptors for Kubernetes, ECS, Container Apps and Cloud Run and check them statically, but it never applies
them ([cloud descriptors](/operations/servers/cloud-descriptors)). Production decisions that need your judgment:
[development or production configuration?](/concepts/choices/dev-or-production-config).

## What can go wrong

| What you see | Why | What to do |
|---|---|---|
| `Refusing to deploy a SNAPSHOT build` | the Spring Boot service uses a local development build of the PSO Java artifacts | release them with a fixed version; `--allow-snapshot` only for a development deployment |
| `SEC005` with `--env production` | issuer, audience or key source are not in the environment of this shell | set the `PSO_JWT_*` variables where the check runs |
| `Deployment requires explicit authorization` (exit code 3) | `--yes` is missing | read the plan, then add `--yes` |
| `Health verification failed; rolled back to ...` | the health URL did not answer ready in time | read the new release's log; the release stays in `releases/` |
| `Artifact catalog/uv.lock is missing or does not match its recorded checksum` from `deploy:plan --target native` | the native target is for jars and Node packages; an ASP.NET Core, Laravel, FastAPI or Django service has no runnable artifact | deploy it as an image (step 4) |
| an image build cannot find the PSO packages | they are not vendored into the project | `pso docker:init --vendor`, and commit the vendored folders |

## Common mistakes

- Treating the activation of a release directory as a process restart.
- Deploying without `--health-url`, or with one that the old process answers, and learning about a broken release from users.
- Reusing a development key, open CORS or a `.env` file in production.
- Rolling back the code and expecting the database to follow: rollback never reverts migrations, so write migrations that the
  previous release can still run against.
