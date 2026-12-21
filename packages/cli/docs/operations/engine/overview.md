---
title: The infrastructure engine
description: Why PSO resolves infrastructure from declarations, what the engine does in each step, and where its responsibilities stop.
order: 10
status: implemented
keywords: [infrastructure, pso.infra.json, .infra, provisioning, reconciliation, environments, tls, mutual tls, secrets, identity provider, keycloak, nginx, docker, ssh]
related: [operations/engine/contract, operations/engine/resource-lifecycle, operations/engine/security-and-certificates, operations/engine/identity-reconciliation, operations/engine/edge-protection, operations/containers/containers, operations/servers/remote-hosts, operations/engine/migration]
---
> [!STATUS]
> **Implemented and verified (since 0.2.0).** Unit and CLI tests with real files, the real Docker Compose parser and the real nginx; a reference workspace (`support/fixtures/pso-reference`: one orchestrator, two Spring services, two shells, three microfrontends, Keycloak, TLS and mutual TLS) provisioned, started in containers, validated through the edge, used in real Chrome and deployed with an automatic rollback. Remote Linux hosts are a deployment target over SSH ([remote hosts](/operations/servers/remote-hosts)).
>
> A service of the experimental Rust runtime was also run in the stack: a workspace with an orchestrator and a Rust service with PostgreSQL and `mtls: true`, built with `pso docker:build --vendor` and started with `pso docker:up`, answered the reference CRUD through the edge, and refused a direct connection without a client certificate.
>
> **Not validated:** a deployment to a real production server.
>
> **By design:** PSO creates no DNS records at a provider.

In 0.1 a developer described the application declaratively (services, routes, contracts, frontends) but still wrote the infrastructure by hand: certificates, the identity provider's clients and redirect URIs, nginx server blocks, compose files, environment variables in each service, and the same host names repeated in all of them. Every new frontend or service meant editing five files consistently. The engine, since 0.2.0, removes that work: **the developer declares what the application needs, PSO resolves how it is configured and run.**

## What you declare, and what PSO derives

| Source of truth | Declares |
|---|---|
| `pso.workspace.json` | services, ports, roles, dependencies, databases, frontends |
| `ROUTES.pso.ts`, `FEI.pso.ts`, `MEI.pso.ts` | routes, public and protected pages, scopes, microfrontend mounts |
| `pso.infra.json` (new, optional) | environments (local, staging, production), host names, where TLS material and secrets come from, the identity provider, which hops use mutual TLS, container limits |

Nothing in `pso.infra.json` repeats the workspace: it only says what the application code cannot know. Without it, PSO derives a single local development environment. `pso infra:init` writes a starting contract.

From these three sources the engine derives every resource of an environment: a development certificate authority and one certificate per container (with exactly the names its clients verify), the mutual-TLS client identity of the orchestrator, generated development secrets, the Keycloak realm (one OIDC client per shell, its redirect URIs and web origins computed from the hosts), the edge gateway's nginx configuration (one server per host; the edge itself runs the framework's own image, which carries its native error responses and sends no server identification), the static server of each shell, each shell's runtime configuration, the container topology, the proposed hosts entries and the environment of each service when it runs as a local process.

Every service runtime gets the same contract from the engine, so a service never carries infrastructure of its own: its certificate and key, the authority it trusts, mutual TLS when the service is declared with `"mtls": true` (the service then refuses any client without a certificate from the environment's authority, and the orchestrator gets its client identity), its database, its secrets as files under `/run/secrets/`, its name and its prefix. Spring Boot services receive them as Spring properties; .NET, Laravel, FastAPI, Django and the experimental Rust runtime receive the `PSO_*` variables their configuration pages list ([Backends](/backends/runtimes)).

## One infrastructure folder: `.infra/` (0.3.1)

Everything about a workspace's infrastructure lives in `.infra/`. PSO never creates a second infrastructure folder at the root of the workspace.

| Part | Who writes it | In Git |
|---|---|---|
| `.infra/custom/` | **you**: compose overrides, scripts and systemd units for the deployment host, nginx snippets, runbooks | yes |
| `.infra/dispatch/` | `pso dispatch:install`, once (a local development broker; yours to edit afterwards) | yes |
| `.infra/work/` | the CLI: `pso dev` registry and logs, test history and reports, build artifacts, Studio state (a root `.pso/` before 0.3.1) | no |
| everything else (`ca/`, `certs/`, `secrets/`, `identity/`, `nginx/`, `docker/`, `sites/`, `deploy/`, `state.json`, ...) | PSO, from the declarations | no |

PSO never writes, renders or deletes anything in `.infra/custom/`, and never puts key material or secrets in a committed folder. The ignore rules are an allow-list (see [the `.infra` directory](/operations/engine/contract#the-infra-directory)): what PSO adds in a later version stays out of Git from the start.

A workspace created before 0.3.1 may have a root `infra/` folder: `infra/dispatch/` was written by `pso dispatch:install`, the rest holds the workspace's own files, kept there because `.infra/` was entirely ignored. `pso infra:consolidate` reports what would move; `--apply` moves PSO's files and fixes the ignore rules; `--include-custom` also moves your files into `.infra/custom/`; `--rewrite-references` updates the scripts and documents that name the old paths (with a backup of each file; database migrations are reported, never changed).

```bash
pso infra:consolidate                                                   # report only
pso infra:consolidate --apply --include-custom --rewrite-references     # one folder
```

A deployment host that runs these files from a checkout of the repository finds them at the new path after its next update: update the paths of installed units and scripts there too.

![PSO Studio Infrastructure page for the local development environment: no pending change, no drifted file, nothing to supply, eighteen resources; the environment uses the pso.localhost domain, Docker, the pso-dev-ca certificate authority, local secrets and Keycloak](@/assets/screenshots/studio-infrastructure.png)

*PSO Studio, Infrastructure page: what the engine derived for the environment, and whether anything is pending, drifted or still to supply.*

## The pipeline

1. **Discover.** The workspace file, the frontend declarations and the contract are read as data.
2. **Build a dependency graph.** Resources depend on each other (a certificate on its authority, a runtime configuration on its site directory); the graph also gives the container startup order.
3. **Identify missing or invalid resources.** Each resource is inspected against the disk without changing anything: `pso infra:plan`.
4. **Generate what is authorized.** In a development environment PSO generates development material. In staging and production it never generates certificates, keys or secrets: those are supplied by the operator, and PSO only verifies them.
5. **Configure references.** Generated configuration refers to certificates by mount path and to secrets by name (`secret://db-catalog`), never by value.
6. **Validate connectivity and security.** `pso infra:validate --probe` checks the running environment for real, through the edge, with certificate verification.
7. **Reconcile.** When a service, a shell or a microfrontend registration changes, the affected resources are updated automatically (development) or reported (other environments).
8. **Report actionable errors.** Every refusal names the declaration responsible and the command that fixes it.

## Why it is built this way

- **Idempotency is the safety property.** Running `pso infra:apply` twice changes nothing the second time; a valid certificate, key or secret is never regenerated because a command ran again. Regeneration happens only when something is missing, invalid (wrong authority, missing host name, mismatching key, expired) or when you ask for it (`pso infra:rotate`).
- **Ownership is explicit.** A resource is either PSO's (`owner: pso`) or the operator's (`owner: external`). PSO writes only its own resources, and only files whose content it can prove it wrote (their hash is in `.infra/state.json`). A hand edit is *drift*: reported, never overwritten silently.
- **The engine composes existing PSO pieces.** The edge and shell servers use the same nginx renderer as `pso frontend:nginx` and the runtime agent; shells are published with the same release engine as `pso frontend:publish`; containers run on Docker Engine and Compose. PSO owns the topology, the order of operations and the verification, not the container runtime.
- **Production never runs on untrusted material.** A production environment that names the development authority is a contract error, local secret storage is refused outside development, and `dev-token` sign-in is refused in production.

## Where to go next

- [The infrastructure contract and the `.infra` directory](/operations/engine/contract)
- [Resource lifecycle: ownership, drift, repair, recovery](/operations/engine/resource-lifecycle)
- [Security model, certificates and secrets](/operations/engine/security-and-certificates)
- [Hosts and environments](/operations/engine/hosts-and-environments)
- [Identity provider reconciliation (Keycloak)](/operations/engine/identity-reconciliation)
- [Edge protection and native error responses](/operations/engine/edge-protection)
- [The container engine](/operations/containers/containers)
- [Local development](/operations/local/local-development)
- [Deployment](/operations/containers/deployment)
- [Remote hosts and SSH deployment](/operations/servers/remote-hosts)
- [Studio infrastructure console and API Client](/studio/infrastructure-and-api-client)
- [Migrating a 0.1 workspace](/operations/engine/migration)
- [Troubleshooting](/operations/troubleshooting/infrastructure)

## Limits
- Remote deployment runs over SSH on a Linux host that already has Docker and Compose ([remote hosts](/operations/servers/remote-hosts)): PSO never installs Docker or opens firewall ports there.
- DNS records are never created; certificates for staging and production are never generated; system trust stores are never changed.
- After the first import, PSO keeps the Keycloak realm in line through its administration API and changes only the clients and roles it created; users, credentials, sessions and client secrets are never changed, and sensitive changes need `--yes` ([identity reconciliation](/operations/engine/identity-reconciliation)).
- The engine reads FEIs statically: a FEI declaration with errors is skipped until `pso frontend:validate` passes.
