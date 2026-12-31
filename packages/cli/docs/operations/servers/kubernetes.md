---
title: Deploy to Kubernetes
description: Deploy signed releases to a namespace of a cluster you already have, through your kubeconfig context, with a namespace Role instead of cluster-admin, a server-side plan diff, rollout waiting and rollback to the previous ReplicaSet.
order: 140
status: implemented
keywords: [kubernetes, k8s, kubectl, kubeconfig, context, namespace, rbac, role, server-side apply, field manager, rollout, replicaset, rollback, kind, registry, digest]
related: [operations/servers/overview, operations/servers/connect-a-server, operations/servers/deploy-a-release, operations/releases/release-signing, operations/servers/rollback-and-recovery, operations/servers/cloud-descriptors]
---
> [!STATUS]
> The Kubernetes connection provider is exercised by the test suite against a real cluster: kind v0.33.0 with the node image `kindest/node:v1.36.4`, kubectl 1.36, a local registry pulled by digest, and a deployer bound only to the namespace Role below.
>
> **Not validated:** on a managed cluster (EKS, AKS, GKE and others) or with authentication plug-ins such as cloud CLIs. NetworkPolicy enforcement depends on your cluster's network plug-in: on kind, a pod without `dependsOn` was blocked from the service.
>
> **By design:** PSO creates no cluster, namespace, RBAC object, Ingress, certificate or registry, and spends no money. The release signature is checked by PSO before it applies anything; it is not enforced inside the cluster.

A *Kubernetes connection* is a context of your kubeconfig and a namespace. PSO deploys into that namespace with the **same commands** as for a Linux server (`connection:test`, `release:sign`, `release:plan`, `release:deploy`, `release:status`, `release:rollback`, `release:logs`, `environment:secret`, `trust:*`), and with the same promises where they apply: the release is signed and verified before anything changes, the plan shows the exact difference, a replay or downgrade is refused, a failed rollout is detected and rolled back, secrets are never printed, and objects PSO did not create are never touched.

```bash
pso connection:add prod --provider kubernetes --context my-cluster --namespace shop
pso connection:test prod
pso release:sign production --signer release-bot --sequence 7
pso release:plan production --signed shop.release.signed.json
pso release:deploy production --signed shop.release.signed.json --yes
```

## How PSO talks to the cluster

Through **kubectl**: the one on your `PATH`, or the file named by `PSO_KUBECTL`. Version 1.27 or newer is required; `connection:test` warns when kubectl is more than one minor version away from the API server (outside kubectl's supported skew).

- PSO never reads, copies or writes your kubeconfig. It passes `--context`, `--namespace` and, when you gave one, `--kubeconfig <file>` to kubectl, which authenticates with the context's own credentials (a token, a client certificate or an authentication plug-in). Nothing secret is stored by PSO for a Kubernetes connection.
- Every write is a **server-side apply with the field manager `pso`**, without `--force-conflicts`. A field that another manager owns (a HorizontalPodAutoscaler that owns `replicas`, a person who edited the Deployment with `kubectl edit`) is reported as a conflict in the plan; PSO never takes it over.
- Every object PSO creates carries `app.kubernetes.io/managed-by=pso` and `app.kubernetes.io/part-of=<application>`. An object of the same name without that label is **refused**, never adopted; another PSO application's object is refused too.
- PSO creates, changes or deletes no namespace, no RBAC object and nothing cluster-scoped, in any namespace.

Why kubectl and not a client library: it adds no dependency to PSO, it keeps every authentication method your cluster uses working, and it is the tool your administrator already trusts and audits.

## 1. What the administrator grants, once

You need a namespace and a Role in it, not cluster-admin. `pso environment:plan <env>` prints the manifests for your namespace; an administrator reviews and applies them (PSO never applies RBAC):

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: pso-deployer
  namespace: shop
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "list", "watch", "create", "patch"]
  - apiGroups: ["apps"]
    resources: ["replicasets"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods"]
    verbs: ["get", "list"]
  - apiGroups: [""]
    resources: ["pods/log"]
    verbs: ["get"]
  - apiGroups: [""]
    resources: ["events"]
    verbs: ["list"]
  - apiGroups: [""]
    resources: ["services"]
    verbs: ["get", "list", "create", "patch"]
  - apiGroups: ["networking.k8s.io"]
    resources: ["networkpolicies"]
    verbs: ["get", "list", "create", "patch"]
  - apiGroups: [""]
    resources: ["secrets"]
    verbs: ["get", "list", "create", "patch", "delete"]
  - apiGroups: [""]
    resources: ["configmaps"]
    verbs: ["get"]
    resourceNames: ["pso-trust"]
```

A RoleBinding gives it to the user or ServiceAccount of your context. A second Role, `pso-trust-admin`, lets a namespace administrator change the trusted signers (the ConfigMap `pso-trust`); the deployer can read the trust store but not change it, so a deployer cannot trust its own key. `connection:test` verifies every rule with `kubectl auth can-i` and tells you which are missing.

Two honest limits of RBAC itself: a principal who may create pods in a namespace can read the Secrets of that namespace through a pod, and a principal who may patch Deployments can bypass PSO with kubectl. PSO checks signatures before *it* applies a release; to make unsigned images impossible to run in the cluster, add an admission policy of your own (PSO does not ship one).

## 2. Connect and test

```bash
pso connection:add prod --provider kubernetes --context my-cluster --namespace shop
pso connection:add prod --provider kubernetes --context ci --namespace shop --kubeconfig /secure/ci.kubeconfig
pso connection:test prod
```

The namespace may not be `default` or a `kube-*` namespace. The test is read-only and reports each layer:

```text evidence="expected"
OK   kubectl         client v1.36.1
OK   context         context "pso-deployer" found in /secure/ci.kubeconfig (PSO reads only the context names)
OK   api-server      Kubernetes v1.36.4 answered
OK   namespace       namespace shop: not readable with this identity (expected with a namespace Role); its existence is checked when a release is applied
OK   permissions     every permission PSO needs in shop is granted (verified with kubectl auth can-i)
OK   privilege       not a cluster administrator (good: PSO needs only the namespace Role)
OK   trust           1 trusted signer(s) in ConfigMap pso-trust
```

With a cluster-admin context the `privilege` line says so as a warning: it works, but a narrower identity is the point.

## 3. The declaration and the release

`pso environment:add production --connection prod --service shop --port 8080` writes a declaration for a Kubernetes connection. A complete one with two services:

```ts
import { defineDeployment } from "@pso/deploy";

export default defineDeployment({
  name: "shop", environment: "production",
  connection: { provider: "kubernetes", credentials: "prod" },
  source: { provider: "artifact", path: "deploy/production.images.json" },
  services: [
    { name: "orchestrator", runtime: "node", port: 8080, instances: 2, route: { path: "/" }, dependsOn: ["catalog"],
      secrets: { DB_PASSWORD: "shop-db-password" }, health: { path: "/health/live", readyPath: "/health/ready", timeoutSeconds: 300 }, shutdownGraceSeconds: 30 },
    { name: "catalog", runtime: "java", port: 8081, instances: 2, health: { readyPath: "/actuator/health", timeoutSeconds: 300 }, shutdownGraceSeconds: 30 },
  ],
  strategy: { type: "rolling", autoRollback: true, retention: { keep: 5 } },
});
```

The **release is the images file**: one image per service, pinned to a digest, because a tag can move after a release is signed.

```json
{ "images": {
  "orchestrator": "registry.example.com/shop/orchestrator@sha256:3f1c…",
  "catalog": "registry.example.com/shop/catalog@sha256:9ab0…" } }
```

**Several orchestrators** are several services with a `route`. PSO does not read `pso.workspace.json` here, so give each additional one its own `PSO_CHANNELS_REDIS_PREFIX` and `RATE_LIMIT_PREFIX` in `env` when they share a Redis ([several orchestrators](/orchestrator/architecture)).

**The registry is yours.** Build, test and scan the images in your CI, push them to a registry the cluster can pull from (with an `imagePullSecret` on the namespace's default ServiceAccount if it is private), and write the digests the push reported. PSO does not build images in a cluster and does not run pipelines there.

What PSO renders for each service is the same hardened posture as [`pso deploy:init --target kubernetes`](/operations/servers/cloud-descriptors) (the tests check it with the same `deploy:validate` rules): a Deployment (non-root numeric user, read-only root file system, all capabilities dropped, `RuntimeDefault` seccomp, no service-account token, readiness and liveness probes, memory limit, a `/tmp` emptyDir), a ClusterIP Service, and NetworkPolicies: a default deny for the application, ingress to a service only from the services that declare `dependsOn` it, and ingress from anywhere to the service with a `route` (put your Ingress or Gateway, and TLS, in front of it). Secrets arrive as `secretKeyRef` environment variables.

| Declaration | On Kubernetes |
|---|---|
| `strategy: rolling` | RollingUpdate with `maxUnavailable: 0`, `maxSurge: 1`: the old pods serve until the new ones are ready (one instance is enough) |
| `strategy: recreate` (`downtimeAcknowledged: true`) | Recreate: the old pods stop first |
| `instances` | `replicas` |
| `health.readyPath` / `health.path` | readiness / liveness probe paths. Without `path`, both use `readyPath`, except for an orchestrator of the workspace: its liveness is `/health/live`, so an outage of Redis does not restart it. PSO recognizes it by its name in `pso.workspace.json`; under another name, declare `path: "/health/live"` |
| `health.scheme: "https"` | both probes use HTTPS, for a service that serves HTTPS itself |
| `health.clientCertificate` | both probes run inside the container and present a certificate, for a service that requires one ([mutual TLS](#mutual-tls-with-a-service)) |
| `health.timeoutSeconds` | the rollout deadline (`progressDeadlineSeconds`), 30 to 3600 seconds, default 300 |
| `shutdownGraceSeconds` | the time the application has to stop. `terminationGracePeriodSeconds` is this plus the 5-second pause below |
| `resources.memoryMb`, `resources.cpus` | memory limit, CPU limit |
| `strategy.retention.keep` | `revisionHistoryLimit`: how many releases a rollback can reach |
| `secrets` | Kubernetes Secrets created with `pso environment:secret`, received as environment variables |
| `files` | the same Secrets, or [those of cert-manager](#certificates-from-cert-manager), received as read-only files under `/run/pso/` (certificates and keys) |

A pod that is being replaced keeps serving for 5 seconds before it stops (`preStop`), because the cluster still sends it connections for a moment. The pause runs `sleep` in the container: in an image without it, the pod stops at once and a few connections can be refused. A release published before this pause existed gets it with its next release; a rollback returns to the pod exactly as it was published.

What does not map is an **error with the reason**, never ignored: `blue-green`, `static`, `proxy`/nginx, `runtime`/systemd, `pipeline`, `start`, `build`, `test`, `dir`, `internalPort`, `ports`, `infrastructure` and migration commands. Commands that need the PSO agent (`agent:*`, `release:approve`, `release:cancel`, `release:recover`, `release:service`, `release:nginx`, `release:url`, `environment:policy`, `environment:access`, `environment:provision`...) fail with guidance on the Kubernetes way to do the same thing.

### HTTPS between the orchestrator and a service

The orchestrator sends the user's token to another pod only over HTTPS, so a service with guarded routes serves HTTPS itself. You bring the certificate: it must be valid for the name the orchestrator calls, which is the name of the service (`catalog`). PSO issues none for a cluster.

Store the certificate, its key and the certificate of the authority as secrets of the environment. Each value is a whole PEM file, from standard input:

```bash
pso environment:secret production catalog-tls-crt < catalog.crt
pso environment:secret production catalog-tls-key < catalog.key
pso environment:secret production shop-ca < ca.crt
```

Windows PowerShell has no `<`: use `Get-Content -Raw catalog.crt | pso environment:secret production catalog-tls-crt`.

Then declare the files and the HTTPS probe:

```ts title="deploy/production.deployment.pso.ts (the services)"
services: [
  { name: "catalog", runtime: "java", port: 8081, instances: 2,
    health: { readyPath: "/actuator/health", scheme: "https", timeoutSeconds: 300 },
    files: { "/run/pso/tls/tls.crt": "catalog-tls-crt", "/run/pso/tls/tls.key": "catalog-tls-key" },
    env: { SERVER_SSL_CERTIFICATE: "file:/run/pso/tls/tls.crt", SERVER_SSL_CERTIFICATE_PRIVATE_KEY: "file:/run/pso/tls/tls.key" } },
  { name: "gateway", runtime: "node", port: 3000, instances: 2, route: { path: "/" }, dependsOn: ["catalog"],
    health: { path: "/health/live", readyPath: "/health/ready", timeoutSeconds: 120 },
    files: { "/run/pso/tls/ca.crt": "shop-ca" },
    env: { PSO_UPSTREAM_CATALOG: "catalog:8081", PSO_UPSTREAM_CATALOG_PREFIX: "/catalog", PSO_UPSTREAM_CATALOG_TLS: "true",
      PSO_UPSTREAM_CATALOG_TLS_CA_FILE: "/run/pso/tls/ca.crt" } },
],
```

Those variables are the ones of Spring Boot. A .NET, Laravel, Python or Rust service reads `PSO_TLS_CERT_FILE` and `PSO_TLS_KEY_FILE`.

- A file is always under `/run/pso/`, so it never hides what the image has, and only the user of the pod can read it.
- The plan stops when a secret that a file names does not exist. Nothing is applied.
- The kubelet does not verify the certificate of a probe. The orchestrator does verify it, with the authority you give it.
- To renew a certificate, store it again under the same names and restart the pods: `kubectl rollout restart deployment/catalog`. A rollback uses the stored certificate, not the one of that time.

### Files, events and channels

[Channels](/orchestrator/connections/channels), [Dispatch](/dispatch/overview) and [files](/orchestrator/requests/file-uploads) work across the replicas with these settings:

| For | Settings |
|---|---|
| channels in every replica | `PSO_CHANNELS_BUS=redis`, `PSO_CHANNELS_REDIS_URL` and `PSO_CHANNELS_BUS_SECRET` as `secrets`, and `PSO_CHANNELS_ALLOWED_ORIGINS` with the address of the page. Connections do not have to return to the same replica |
| events | `PSO_DISPATCH_ENABLED=true`, `PSO_DISPATCH_TRUST_MODE=required`, the address of the broker, and the [signing keys](/dispatch/operate/security-and-observability#publisher-authentication) as `secrets` |
| files of a service | `s3` or `azure` in [PSO Storage](/backends/spring/storage). A declaration cannot ask for a persistent volume, and a file on the disk of a pod disappears with it |
| Redis or a file store with a private authority | the orchestrator reads `NODE_EXTRA_CA_CERTS`; the image of a Spring service must have the certificate in the trust store of the JVM (`keytool -importcert -cacerts` in its Dockerfile) |

With the [generated manifests](/operations/servers/cloud-descriptors) a Spring service can also keep its files on a `PersistentVolumeClaim` that you add in the overlay, with `fsGroup: 10001`, `PSO_STORAGE_PROVIDER=local` and `PSO_STORAGE_LOCAL_ROOT` in a folder of the volume. Replicas on several nodes need a volume that several nodes can write (`ReadWriteMany`).

While Redis is away, publishing an event answers [`503`](/dispatch/operate/reliability#when-the-broker-does-not-answer) and the orchestrator leaves the Service after about 60 seconds with the generated manifests, for every route. To keep the other routes available, set `PSO_READINESS_OPTIONAL=dispatch,channels`.

### Mutual TLS with a service

With mutual TLS, the service refuses a caller without a client certificate. A probe of Kubernetes presents none, so that service would never become ready. Declare `health.clientCertificate`: the probes then run inside the container and present the certificate you name.

Store the certificate of the orchestrator too, issued by the same authority:

```bash
pso environment:secret production gateway-client-crt < gateway.crt
pso environment:secret production gateway-client-key < gateway.key
```

These are the changes to the example above:

```ts title="deploy/production.deployment.pso.ts (the services)"
services: [
  { name: "catalog", runtime: "java", port: 8081, instances: 2,
    health: { readyPath: "/actuator/health", scheme: "https", timeoutSeconds: 300,
      clientCertificate: { cert: "/run/pso/tls/tls.crt", key: "/run/pso/tls/tls.key", ca: "/run/pso/tls/ca.crt" } },
    files: { "/run/pso/tls/tls.crt": "catalog-tls-crt", "/run/pso/tls/tls.key": "catalog-tls-key", "/run/pso/tls/ca.crt": "shop-ca" },
    env: { SERVER_SSL_CERTIFICATE: "file:/run/pso/tls/tls.crt", SERVER_SSL_CERTIFICATE_PRIVATE_KEY: "file:/run/pso/tls/tls.key",
      SERVER_SSL_CLIENT_AUTH: "need", SERVER_SSL_TRUST_CERTIFICATE: "file:/run/pso/tls/ca.crt" } },
  { name: "gateway", runtime: "node", port: 3000, instances: 2, route: { path: "/" }, dependsOn: ["catalog"],
    health: { path: "/health/live", readyPath: "/health/ready", timeoutSeconds: 120 },
    files: { "/run/pso/tls/ca.crt": "shop-ca", "/run/pso/client/tls.crt": "gateway-client-crt", "/run/pso/client/tls.key": "gateway-client-key" },
    env: { PSO_UPSTREAM_CATALOG: "catalog:8081", PSO_UPSTREAM_CATALOG_PREFIX: "/catalog", PSO_UPSTREAM_CATALOG_TLS: "true",
      PSO_UPSTREAM_CATALOG_TLS_CA_FILE: "/run/pso/tls/ca.crt", PSO_UPSTREAM_CATALOG_TLS_CERT_FILE: "/run/pso/client/tls.crt",
      PSO_UPSTREAM_CATALOG_TLS_KEY_FILE: "/run/pso/client/tls.key" } },
],
```

A .NET, Laravel, Python or Rust service reads `PSO_TLS_CLIENT_AUTH=require` and `PSO_TLS_CLIENT_CA_FILE`.

- `cert`, `key` and `ca` are files of the same service. Here the probe presents the service's own certificate, which must then be valid for a client too (extended key usage `clientAuth`). You may give it another one.
- This probe verifies the certificate of the service, which must have the service's name (`catalog`), as for the orchestrator.
- The probe needs `node` in the image when `runtime` is `node`, and `curl` in every other. The images PSO generates have them.
- To turn it on without an interruption, first publish the orchestrator with its client certificate, then a release in which the service requires it.
- When a pod does not become ready, `kubectl describe pod` shows why the probe failed.

### Certificates from cert-manager

[cert-manager](https://cert-manager.io) creates certificates in a cluster, keeps each one in a Kubernetes Secret and renews it. `files` reads that Secret: write its name and the key, instead of the name of a PSO secret.

```ts title="deploy/production.deployment.pso.ts (the files of catalog)"
files: {
  "/run/pso/tls/tls.crt": { secret: "catalog-cert", key: "tls.crt" },
  "/run/pso/tls/tls.key": { secret: "catalog-cert", key: "tls.key" },
  "/run/pso/tls/ca.crt": { secret: "catalog-cert", key: "ca.crt" },
},
```

`catalog-cert` is the `secretName` of the `Certificate`, which you create in the namespace of the connection. Its `dnsNames` must include the name of the service (`catalog`). For [mutual TLS](#mutual-tls-with-a-service), its `usages` must include `client auth`:

```yaml title="certificate.yaml"
apiVersion: cert-manager.io/v1
kind: Certificate
metadata: { name: catalog, namespace: shop }
spec:
  secretName: catalog-cert
  dnsNames: [catalog]
  usages: [server auth, client auth]
  issuerRef: { name: shop-ca }
```

- PSO only reads that Secret. It never changes or deletes it, and never prints its values. No new permission is needed.
- The plan stops when the Secret does not exist or does not have the key. Some issuers write no `ca.crt`: store the authority with `pso environment:secret` then.
- Both kinds may be mixed in `files`. A Secret of another tool works the same way.

**After a renewal**, Kubernetes updates the files in the running pods within about a minute. What reads them again:

| Who | What to do |
|---|---|
| the orchestrator, for its calls to services | nothing: it reads the new authority and client certificate by itself |
| a Spring Boot service | use an SSL bundle, below, instead of `SERVER_SSL_CERTIFICATE` |
| any other service | restart it before the old certificate expires: `kubectl rollout restart deployment/<service>` |

```ts title="deploy/production.deployment.pso.ts (the variables of a Spring Boot service)"
env: {
  SERVER_SSL_BUNDLE: "web",
  SPRING_SSL_BUNDLE_PEM_WEB_RELOADONUPDATE: "true",
  SPRING_SSL_BUNDLE_PEM_WEB_KEYSTORE_CERTIFICATE: "file:/run/pso/tls/tls.crt",
  SPRING_SSL_BUNDLE_PEM_WEB_KEYSTORE_PRIVATEKEY: "file:/run/pso/tls/tls.key",
  // only for mutual TLS
  SERVER_SSL_CLIENT_AUTH: "need",
  SPRING_SSL_BUNDLE_PEM_WEB_TRUSTSTORE_CERTIFICATE: "file:/run/pso/tls/ca.crt",
},
```

## 4. Trust, sign, plan, deploy

Kubernetes releases are **always** signed. The administrator trusts the signer's public key in the namespace (the deployer's own attempt is refused by RBAC, exit code 4):

```bash
pso signer:generate release-bot                       # on the machine that signs (CI)
pso trust:add production --public-key-file release-bot.pub.pem --name release-bot --yes   # administrator
pso release:sign production --signer release-bot --sequence 2
pso release:plan production --signed shop.release.signed.json
```

The plan verifies the signature against the namespace's trust store, refuses a sequence that is not greater than the highest one this application has run (replay or downgrade), checks every permission, checks that each object is PSO's own or absent, checks that each referenced Secret exists, and then asks the API server for a **server-side dry run**. The difference is shown field by field:

```output evidence="expected"
Kubernetes plan 4be1c09a2d7f  (shop -> production, context pso-deployer, namespace shop, Kubernetes v1.36.4)
  release       s1-0c9a4b1e22f3  ->  s2-7d02ce51a8b0 (sequence 2, images file sha256 7d02ce51a8b04c1e…)
  provenance    AUTHENTIC, signed by release-bot (sequence 2); integrity verified
  strategy      rolling (RollingUpdate: maxUnavailable 0, maxSurge 1; the old pods serve until the new ones are ready)
  images
    orchestrator     registry.example.com/shop/orchestrator@sha256:…
    catalog          registry.example.com/shop/catalog@sha256:…
  changes (server-side dry run, field manager pso)
    unchanged NetworkPolicy/shop-default-deny
    update    Deployment/orchestrator
                spec.template.metadata.annotations.pso.devmboo.github.io/release: "s1-0c9a4b1e22f3" -> "s2-7d02ce51a8b0"
                spec.template.spec.containers[0].image: "…@sha256:3f1c…" -> "…@sha256:5e77…"
    unchanged Service/orchestrator
  rollback      eligible, to s1-0c9a4b1e22f3. the previous ReplicaSet revision of each Deployment (release s1-0c9a4b1e22f3) is kept; application rollback does not undo database changes
```

`release:deploy --signed <file> --plan <hash> --yes` re-makes the plan and refuses it if anything changed since (`the plan is stale`), applies it, then **waits for every rollout** with the conditions of `kubectl rollout status` (all replicas updated and available, no old pod left). It stops early when a new pod cannot start (crash loop, image pull failure, missing Secret); otherwise it waits up to the service's rollout deadline. Either way, it shows the log of the pod that failed (see below).

## 5. Failure, rollback, status

A failed rollout is rolled back automatically (unless `autoRollback: false`): every Deployment of the application gets the pod template of the ReplicaSet of the previous **known-good** release (one whose rollout completed), applied with the field manager `pso`, so Kubernetes scales that same ReplicaSet back up. With `maxUnavailable: 0` the old pods kept serving the whole time.

```text evidence="expected"
deploy k20261220041512-s3-91be04aa7c3d: ROLLED_BACK   release s3-91be04aa7c3d (previous s2-7d02ce51a8b0)
  FAILED          orchestrator     pod orchestrator-5c9f7d8b4-x2kqp cannot start: CrashLoopBackOff (1 restart(s)): back-off 10s restarting failed container=orchestrator ...
    last lines of orchestrator-5c9f7d8b4-x2kqp, from the container that stopped (sanitized):
      | broken build: exiting
  READY           catalog          1/1 ready (revision 3)
  automatic rollback:
    rollback k20261220041610-rollback-s2-7d02ce51a8b0: COMPLETED   release s2-7d02ce51a8b0 (previous s3-91be04aa7c3d)
      ROLLED-BACK     catalog          1/1 ready (revision 4)
      ROLLED-BACK     orchestrator     1/1 ready (revision 4)
```

The log is the last 200 lines of one failing pod of each service, up to 16,000 bytes, with secrets masked. It is read before the rollback, which removes that pod. A pod that runs but never becomes ready shows its log too. With `--json`, it is `log` of the service.

```bash
pso release:status production                 # active and previous release, readiness, images, conditions
pso release:history production                # every kept ReplicaSet revision with its release, sequence and signer
pso release:rollback production --yes         # to the previous known-good release (never a release that failed)
pso release:rollback production --to s1-0c9a4b1e22f3 --yes
pso release:logs production --service catalog   # the log of every pod of the service
```

`release:logs` shows each pod under its own heading, with its state and release, the ready ones first. A pod that is being stopped is left out. PSO reads the last 500 lines of each pod and shows the newest ones, up to `--bytes` (16000) for each pod. When older lines are left out, the first line says so.

A rollback needs the release to be kept (`revisionHistoryLimit`) and its signer to be **still trusted**: after `pso trust:revoke`, releases that key signed no longer qualify, not even for rollback. Application rollback does not undo database changes.

## 6. Secrets

```bash
pso environment:secret production shop-db-password         # value from a hidden prompt or standard input
pso environment:secret production --list                   # names only
pso environment:secret production shop-db-password --remove
```

Each value becomes the Kubernetes Secret `pso-secret-<name>` (label `managed-by=pso`), sent to kubectl on standard input, never as an argument, and never printed. A Secret of that name that PSO did not create is left alone. Logs from `release:logs` are masked by pattern; an application that prints its own secret in an unrecognisable form can still leak it.

## What can go wrong

- *`kubectl was not found`*: install kubectl 1.27 or newer, or set `PSO_KUBECTL`.
- *`context "x" is not in your kubeconfig`*: check `kubectl config get-contexts` (or the file given with `--kubeconfig`).
- *`missing permissions in shop: patch deployments.apps, ...`* (exit code 4 on a refused write): the Role is incomplete; `pso environment:plan <env>` prints it.
- *`... already exists ... and is not managed by PSO`*: rename the service or remove that object yourself. PSO never adopts it.
- *`server-side apply reports a conflict`*: another field manager owns a field PSO sets (an autoscaler owning `replicas`, a manual edit). Remove `instances` for an autoscaled service, or undo the manual change.
- *`ImagePullBackOff` / `ErrImagePull`*: the cluster cannot pull the image: wrong digest, a private registry without an `imagePullSecret`, or a registry the nodes cannot reach.
- *`sequence N is not greater than M`*: sign a new release with a higher sequence; to go back, use `release:rollback`.
- *`does not qualify for rollback`*: the release's signer was revoked or is no longer trusted.
