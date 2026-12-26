---
title: Kubernetes, ECS, Container Apps and Cloud Run descriptors
description: Generate hardened deployment descriptors for four platforms, validate them statically, and understand exactly what was and was not verified.
order: 170
status: implemented
keywords: [kubernetes, ecs, fargate, container apps, cloud run, deploy:init, deploy:validate, networkpolicy, securitycontext]
related: [operations/containers/docker, operations/releases/distribution-and-installation, security/checklist]
---
> [!STATUS]
> The descriptors are **generated and statically validated**. A hardened container run (non-root uid, read-only root file system, all capabilities dropped, health endpoint reachable) was verified locally with Docker.
>
> **By design:** PSO never applies them to a cluster or cloud account; your platform tooling does.
>
> The Kubernetes files were applied to a real cluster (kind v0.33.0, Kubernetes 1.36.4) with two orchestrators of two replicas each, HTTPS to the service, a private identity provider and a shared Redis. The service was a stand-in.
>
> **Not validated:** on a managed cluster, and the ECS, Container Apps and Cloud Run files have not been applied to any cloud account.

```bash
pso deploy:init --target kubernetes     --registry registry.example.com/pso --tag 1.2.3
pso deploy:init --target ecs            --registry registry.example.com/pso --tag 1.2.3
pso deploy:init --target container-apps --registry registry.example.com/pso --tag 1.2.3
pso deploy:init --target cloud-run      --registry registry.example.com/pso --tag 1.2.3
pso deploy:validate            # add --strict to fail while CHANGE_ME values remain
```

Files go to `deploy/<target>/`. Nothing is applied anywhere and existing files are never overwritten without `--force`.

## Descriptors and the Kubernetes connection provider

These files are for your own platform tooling: PSO does not apply them. To have PSO deploy to a namespace of an existing cluster, use a [Kubernetes connection](/operations/servers/kubernetes): it renders its objects from the deployment declaration with the same hardened pod and container settings (the test suite checks the rendered Deployments with the same `deploy:validate` rules), adds ownership labels, signed image digests and NetworkPolicies derived from `dependsOn`, and applies them with server-side apply. It never creates the `Namespace` that `namespace.yaml` declares here: the namespace is your administrator's.

## What every target gets

| Property | Kubernetes | ECS (Fargate) | Container Apps | Cloud Run |
|---|---|---|---|---|
| Non-root, numeric uid | `runAsNonRoot`, `runAsUser` | `user` | image user | image user |
| Read-only root file system, no capabilities | yes | yes | image defaults | platform sandbox |
| Probes on the service health path | readiness + liveness | `healthCheck` | Readiness + Liveness | startup + liveness |
| Resource limits | requests + limits | task cpu/memory | cpu/memory | cpu/memory |
| Secrets | referenced from a ConfigMap/Secret you create | `valueFrom` Secrets Manager ARNs | Key Vault references | Secret Manager references |
| Only the orchestrator is public | NetworkPolicy default deny + allow from the orchestrator | no load balancer for services | `external: false` for services | `ingress: internal` for services |

Images must be pushed by you; tags are fixed versions (`latest` is refused). Services listen on `0.0.0.0` inside the container through `HOST`.

## What you supply on Kubernetes

The files are complete Kubernetes objects, but an orchestrator in production refuses to start until its connections are safe. Add these settings to your copy or in a Kustomize overlay, so that `deploy:init --force` can still regenerate the base:

| Connection | Settings |
|---|---|
| each service (HTTPS is required) | `PSO_UPSTREAM_<NAME>_TLS=true`, and `PSO_UPSTREAM_<NAME>_TLS_CA_FILE` for a private CA; the service's own certificate and an `HTTPS` probe scheme. `PSO_UPSTREAM_<NAME>_ALLOW_PLAINTEXT=true` accepts plain HTTP for that service explicitly |
| an identity provider inside the cluster | `PSO_JWT_JWKS_TRUSTED_HOSTS`, `PSO_JWT_JWKS_PRIVATE_HOSTS=<host>:<port>` and `PSO_JWT_JWKS_CA_FILE` |
| one rate limit for all replicas | `RATE_LIMIT_PROVIDER=redis`, `RATE_LIMIT_REDIS_URL=rediss://...` and the `ioredis` package in the orchestrator |

With [several orchestrators](/orchestrator/architecture), each one gets its own Deployment, Service and public NetworkPolicy, every one may reach the services, and the additional ones receive their own Redis names. Route each public host to its orchestrator in your Ingress or Gateway.

Files generated before 0.3.2 put the pod labels at the wrong indentation and the API server refused them: `deploy:validate` now reports `pod-labels`, and `deploy:init --force` writes them again.

## What `deploy:validate` checks

Run from the files **as they are on disk** (including your edits): root user, writable root file system, privilege escalation, capabilities, seccomp, host namespaces and `hostPath`, missing probes or limits, `latest` tags, secrets written inline, insecure ingress, and unfilled `CHANGE_ME` placeholders (warnings). It is a text-based policy check, not a schema validator for each platform: `kubectl`, `aws` and `az` were not used because they need an API server or an account.

## What the commands print (expected)

```text evidence="expected"
$ pso deploy:init --target kubernetes --registry registry.example.com/pso --tag 1.2.3
created    deploy/kubernetes/gateway.yaml
created    deploy/kubernetes/orders.yaml
created    deploy/kubernetes/namespace.yaml
created    deploy/kubernetes/config.example.yaml
Nothing was applied anywhere. Replace the CHANGE_ME values, then run `pso deploy:validate --target kubernetes`.

$ pso deploy:validate
OK  11 descriptor file(s) in kubernetes, ecs, container-apps, cloud-run
  WARNING deploy/kubernetes/config.example.yaml [placeholder] 3 CHANGE_ME value(s) must be filled in before this can be deployed
  ...
Static validation only: no cloud account was contacted and nothing was deployed.
```

(The file list is abridged and the example used two services; `deploy:validate` reports `OK` while only placeholder warnings remain, and `--strict` turns those warnings into a failure.) A policy violation is an error and exit code 1: for example an edit that changes `readOnlyRootFilesystem` to `false`, or an image tagged `latest`, is reported by rule name (the test suite exercises eleven violation classes).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `--tag must be a fixed version, not 'latest'` | pass a real version |
| a conflict for an existing file | you edited it; `--force` overwrites (commit first) |
| `[placeholder] N CHANGE_ME value(s)` | fill them in; `--strict` fails until you do |
| `inline-secret` | a secret value is written in the file: reference a secret store |

## Common mistakes

- Applying a descriptor with `CHANGE_ME` values still in it.
- Assuming validation means a cluster accepted it: `deploy:validate` contacts none. `kubectl apply --dry-run=server -f deploy/kubernetes` asks yours.
- Publishing the generated services without a network policy or ingress with TLS.

## Next steps

- [Docker](/operations/containers/docker)
- [Production security checklist](/security/checklist)
