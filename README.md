<p align="center">
  <img src="support/assets/branding/pso-logo.svg" alt="PSO Web Framework logo" width="90" height="90">
</p>

<h1 align="center">PSO Web Framework</h1>

<p align="center"><strong>Path Structure Working</strong></p>

<p align="center">
  A framework and CLI for structured web applications: a TypeScript orchestrator as the single public entry point,
  backend services in five runtimes, frontends in three frameworks, one testing experience, Studio and a deployment agent.
</p>

<p align="center">
  <a href="https://github.com/DevMboo/pso-web-framework/releases"><img alt="Release" src="https://img.shields.io/github/v/release/DevMboo/pso-web-framework?include_prereleases&amp;label=release"></a>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <img alt="TypeScript 5.9" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&amp;logoColor=white">
  <img alt="Node.js 24 or newer" src="https://img.shields.io/badge/Node.js-%E2%89%A524-5FA04E?logo=nodedotjs&amp;logoColor=white">
  <img alt="Java 21 or newer" src="https://img.shields.io/badge/Java-21%2B-ED8B00?logo=openjdk&amp;logoColor=white">
  <img alt="Spring Boot 3.5" src="https://img.shields.io/badge/Spring_Boot-3.5-6DB33F?logo=springboot&amp;logoColor=white">
  <img alt="ASP.NET Core 10" src="https://img.shields.io/badge/ASP.NET_Core-10-512BD4?logo=dotnet&amp;logoColor=white">
  <img alt="Laravel on PHP 8.4" src="https://img.shields.io/badge/Laravel-PHP_8.4-FF2D20?logo=laravel&amp;logoColor=white">
  <img alt="FastAPI and Django on Python" src="https://img.shields.io/badge/FastAPI_%7C_Django-Python-3776AB?logo=python&amp;logoColor=white">
</p>

<p align="center">
  <a href="https://devmboo.github.io/pso-web-docs/">Documentation</a> ·
  <a href="https://devmboo.github.io/pso-web-docs/getting-started/quick-start.html">Getting Started</a> ·
  <a href="https://github.com/DevMboo/pso-web-framework/releases">Releases</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

**PSO Web** is a framework and command-line tool (`pso`) for building structured web applications:

- a TypeScript orchestrator that is the single public entry point (structure declared in `MODULE.pso.ts` and `ROUTES.pso.ts`, deny by
  default, validated before it runs);
- backend services that own their data, in five runtimes: **Spring Boot** (the default), **ASP.NET Core**, **Laravel**, **FastAPI** and
  **Django**, each with its PSO development kit (JWT and scopes, RFC 9457 problems, mutual TLS, rate limits, health, structured logs,
  Dispatch events, Channels notifications, tracing);
- frontend shells and microfrontends in **React** (the default), **Angular** and **Vue**, composed in any combination;
- **PSO Testing**: `pso test` on each ecosystem's own runner, with one report, real coverage and native testing libraries;
- a local infrastructure engine (certificates, identity provider, databases, brokers, containers), **PSO Studio** and a deployment agent.

- Documentation: https://devmboo.github.io/pso-web-docs/
- License: [Apache License 2.0](LICENSE) (see also [NOTICE](NOTICE))
- Maintainer: [DevMboo](https://github.com/DevMboo)
- Version in development: `0.3.0-rc.1` (npm packages `0.3.0`; not published yet, see [CHANGELOG.md](CHANGELOG.md))
- Latest published release: `0.2.0-rc.8` (release candidate; Windows x64 distribution; the CLI reports version `0.2.0`)

PSO Web Framework is free and open-source software. It contains no telemetry and transfers nothing unless you ask for it
([privacy policy](https://devmboo.github.io/pso-web-docs/downloads/privacy-policy.html)). Release executables are not Authenticode-signed
yet ([code signing policy](https://devmboo.github.io/pso-web-docs/downloads/code-signing-policy.html)).

## Repository layout

| Path | Contents |
|---|---|
| `packages/` | the framework source: `cli` (the `pso` command, templates, generators, Studio, documentation sources in `cli/docs`), `core`, `http`, `security`, `dispatch`, `channels`, `infra`, `deploy`, `frontend*`, `testing` |
| `dependency/` | what accompanies the distribution, per runtime: the SDK sources (`java/` Spring Boot starters and BOM, `dotnet/`, `php/`, `python/`) with the packages built from them, the bundled Node.js runtime and the launcher |
| `outputs/` | everything generated: release artifacts, publication stages, snapshots, builds, reports, coverage, logs (not committed) |
| `support/` | development resources: `scripts/` (build, release, documentation and validation; `scripts/psd/` builds and signs the Windows distribution), `fixtures/` (validation workloads), `docs/` (maintainer documents and the evidence the documentation tests check), `assets/` (branding), `tools/` (developer launchers), `.signpath/` (code-signing configuration, not active yet) |
| `.github/` | the prepared release workflow (GitHub reads it only at the root) |

## Build from source

Requirements: Node.js 24 or newer, JDK 21 or newer (for the Spring Boot SDK and services), and Git. The .NET 10 SDK, PHP 8.4 with Composer
and Python 3.13 with uv are needed only for those runtimes; without them, `pso` and the SDK builds use pinned toolchain containers. Docker
is optional otherwise (local infrastructure and some integration tests).

```bash
npm ci                 # exact dependency versions from package-lock.json
npm run build          # TypeScript packages, the agent bundle and the diagnostic codes
node packages/cli/bin/pso.js --version

cd dependency/java
./mvnw -B package      # Spring Boot SDK (Windows: .\mvnw.cmd -B package)
./mvnw -B install      # make it available to services generated from this checkout (pso java:install does the same)

node support/scripts/build-sdks.mjs   # the .NET, PHP and Python development kits into dependency/ (kit.json)
```

`support/tools/dev-bin` contains `pso-dev` launchers that run this checkout without shadowing an installed `pso`
([installed and development CLI](https://devmboo.github.io/pso-web-docs/devops/installed-and-development-cli.html)).

## Tests

```bash
npm test                                           # build, then every package's tests
node --test packages/core/test/*.test.ts           # one package's tests
node --test packages/cli/test/docs-*.test.ts       # documentation checks
```

The SDKs have their own tests (`dependency/README.md`). Some suites need Docker, a JDK or local brokers (`node support/scripts/dispatch-brokers.mjs up`); they skip themselves with a reason when the
requirement is missing.

## Releases

Release artifacts are built by scripts, never by hand: `node support/scripts/release.mjs npm` (npm tarballs, SBOM, checksums),
`node support/scripts/release-maven.mjs` (Java artifacts) and `support/scripts/psd/` (Windows installer and portable ZIP; see
[support/scripts/psd/README.md](support/scripts/psd/README.md)). Unsigned builds are labelled as development builds; a production build requires an
Authenticode signing identity and passes a release gate.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for the contribution procedure and [SECURITY.md](SECURITY.md) for reporting vulnerabilities.
