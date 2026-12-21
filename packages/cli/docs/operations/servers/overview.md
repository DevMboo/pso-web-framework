---
title: PSO Web as a Cloud Ecosystem Framework
description: How PSO Web covers development, integration, security, infrastructure, deployment and operations, what Cloud Lifecycle and Operations adds, and what is and is not implemented yet.
order: 10
status: implemented
keywords: [cloud, ecosystem, deployment, operations, ssh, agent, blue-green, studio, cloud lifecycle]
related: [operations/servers/systemd-runtime, operations/releases/release-signing, operations/servers/deploy-to-a-vps, operations/servers/workloads-and-rollback-safety, operations/servers/external-validation, operations/servers/connect-a-server, operations/servers/deploy-a-release, operations/servers/credentials-and-security, operations/containers/build-and-deploy, studio/overview]
---
> [!STATUS]
> Cloud Lifecycle and Operations (CLO) is implemented with two connection providers: **SSH to a Linux server**, exercised against disposable Linux servers (containers with systemd, reached over real SSH), and **[Kubernetes](/operations/servers/kubernetes)**, exercised against a real kind cluster (Kubernetes 1.36) with an RBAC-limited namespace identity.
>
> **Not validated:** beyond [one external cloud virtual machine](/operations/servers/external-validation) (Ubuntu 24.04, 2026-11-15), where public HTTPS through the provider's network filtering was not reachable from the owner's network; the Kubernetes provider on a managed cluster (EKS, AKS, GKE). The macOS Keychain provider is written but has not been run on macOS.
>
> **By design:** PSO deploys to infrastructure you operate (a Linux server or a Kubernetes cluster, managed ones included) and calls no proprietary cloud API such as ECS, Container Apps or Cloud Run. It provisions no cloud resources (no cluster, namespace, registry or load balancer) and spends no money; DNS, public TLS certificates and the firewall stay with your provider.

**PSO Web is a declarative, cloud-oriented ecosystem framework** designed to simplify the entire lifecycle of distributed web applications. It provides one structural foundation for development, integration, security, infrastructure, deployment and operations, so independent teams can work autonomously while the architecture stays consistent. *Build independently. Integrate seamlessly. Operate securely.*

## The six pillars

| Pillar | What PSO provides | Where it is documented |
|---|---|---|
| Development | Structure by convention, modules, routes, generators | Core Concepts, Orchestrator |
| Integration | Service discovery, contracts, event dispatch | Microservices, Event Dispatch |
| Security | Deny by default, JWT, rate limits, mTLS | Security |
| Infrastructure | Servers, reverse proxy, runtimes, private management plane | this section |
| Deployment | Plans, pipelines, blue-green, rolling, recreate, rollback | this section |
| Operations | Durable state, audit, recovery, logs, service control | this section |

These are one product with one security model, not separate tools. The same declarative idea applies everywhere: you describe the result in a file, PSO validates it, shows you the plan and then makes it so.

## The operational architecture

Four responsibilities, deliberately not four separate products:

- **PSO Studio** is the graphical interface (the *Cloud* section; start it with `pso studio --remote`).
- **PSO Deploy Engine** is the single implementation of planning, validation, preparation, activation, recovery and rollback. It runs **on the target server**, so a deployment survives the end of your SSH session.
- **PSO Runtime Agent** is one bundled file that the engine runs in. It opens **no network port**: you reach it through an authenticated SSH connection, and it offers a fixed list of operations, never a shell.
- **PSO Security Engine** is identity (Ed25519 keys), roles, per-request signatures, rate limiting, secrets and a hash-chained audit log, shared by all of the above.

The CLI and Studio are thin clients of the same calls (`Cloud` in `@pso/deploy`), so they enforce identical policy. There are not two deployment implementations.

A **Kubernetes connection** is the other connection provider: there is no agent in a cluster. PSO deploys into a namespace you already have, through your kubeconfig context and `kubectl` (server-side apply with the field manager `pso`), with a namespace Role instead of cluster-admin; the cluster's own controllers run and roll out the pods. See [Deploy to Kubernetes](/operations/servers/kubernetes).

```bash
pso connection:add prod --host 203.0.113.10 --user deploy --auth key --key ~/.ssh/id_ed25519
pso agent:install prod --mode protected --environment production --yes
pso environment:add production --connection prod --repo https://git.example.com/shop.git --domain shop.example.com
pso release:plan production
pso release:deploy production --yes

# or a namespace of an existing Kubernetes cluster
pso connection:add prod-k8s --provider kubernetes --context my-cluster --namespace shop
```

## What is implemented

SSH connections with strict host-key and agent-identity pinning; protected credential storage; environments and static declarations (`DEPLOYMENT.pso.ts`, `PIPELINE.pso.ts`); git and artifact releases pinned to an immutable commit or checksum; blue-green, rolling and recreate strategies; nginx management with ownership markers, validation and graceful reload; Node and Java processes identified by token, not by port; durable deployment state, locks, recovery, rollback; approvals; audit.

Also implemented since: the **systemd** runtime ([systemd runtime](/operations/servers/systemd-runtime)), **signed releases and trusted signers** ([release signing](/operations/releases/release-signing)), workload and rollback-safety rules ([workloads](/operations/servers/workloads-and-rollback-safety)), optional Java dependency scanning, distinct `disabled`/`skipped`/`unavailable`/`failed` check outcomes, and host-administrator recovery ([agent and enrollment](/operations/servers/agent-and-enrollment)). A practical guide: [deploy a real application to a VPS](/operations/servers/deploy-to-a-vps).

The **Kubernetes connection provider** ([Deploy to Kubernetes](/operations/servers/kubernetes)): signed releases of image digests applied to a namespace with server-side apply, a field-level plan from a server-side dry run, refusal of objects PSO did not create, rollout waiting with early failure detection, automatic and manual rollback to the previous known-good ReplicaSet, Kubernetes Secrets, and the minimal namespace Role verified with `kubectl auth can-i`. It is exercised against a real kind cluster by the test suite.

## What is not implemented (read this before relying on it)

- The connection providers are **SSH to Linux** and **Kubernetes** (a namespace of a cluster you already have). AWS, Azure and Google Cloud providers do not exist; PSO provisions no cloud resources (no cluster, namespace, registry, load balancer or certificate) and spends no money.
- On Kubernetes there is no blue-green strategy, no pipeline stages, no approvals and no server-side signature enforcement: PSO verifies the signature before it applies, and the namespace's RBAC decides who may deploy. Managed clusters (EKS, AKS, GKE) were not exercised.
- No **system-scope** systemd units (only the deploy user's own manager: see [systemd runtime](/operations/servers/systemd-runtime)), no automatic TLS certificates or DNS or hosts-file changes, and no resource limits on services.
- The macOS Keychain provider is written but has **not been run** on macOS. The Windows Credential Manager, the Linux Secret Service (a real gnome-keyring in a container) and the encrypted file were exercised.
- The Java dependency scan needs OSV-Scanner on the server or build host and network access to the OSV database; it was exercised with the real OSV-Scanner 2.2.4 against the live database (a known-vulnerable Log4j is blocked, a patched one passes). Without the tool or the network the result is `unavailable`, never a pass.
- The external validation was performed once, by the project owner, on one cloud virtual machine; public HTTPS access through the provider's firewall was not verified: see the [external validation guide](/operations/servers/external-validation).
- Zero downtime is an objective with stated conditions, not a guarantee: see [Deploy a release](/operations/servers/deploy-a-release).

## What can go wrong

Most failures are refusals by design: a plan with blockers, a host key that changed, a stale plan, a policy that disallows a strategy. Each refusal names its reason. The [troubleshooting page](/operations/troubleshooting/cloud) lists them with their fixes.
