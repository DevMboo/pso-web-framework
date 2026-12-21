---
title: TLS and mTLS
description: The transport-security features PSO has - TLS on the orchestrator's own listener, outbound TLS and mutual TLS from the orchestrator and from Spring services - and where TLS starts and ends.
order: 10
status: implemented
keywords: [tls, mtls, https, certificates, reverse proxy, termination, trust store]
related: [security/transport/service-identity, security/secure-routing, operations/containers/docker, backends/spring/http-client]
---
> [!STATUS]
> Inbound TLS on the orchestrator's own listener (with optional client certificates), outbound TLS and mutual TLS from the orchestrator and from Spring services, and TLS between the containers of an environment are implemented and tested with real TLS servers (`packages/cli/test/inbound-tls.test.ts`, `packages/cli/test/mtls.test.ts`).
>
> **By design:** PSO makes no end-to-end encryption claim: whoever terminates TLS sees the plaintext.

## What exists

| Capability | Where | Guide |
|---|---|---|
| TLS on the orchestrator's own listener: `PSO_HTTP_TLS_CERT_FILE` and `PSO_HTTP_TLS_KEY_FILE` (PEM, set together), and `PSO_HTTP_TLS_CLIENT_CA_FILE` to require a client certificate issued by that authority (mutual TLS). A certificate without its key, or an unreadable file, stops start-up; there is no silent fallback to HTTP | orchestrator listener (since 0.2.0) | [Security and certificates](/operations/engine/security-and-certificates) |
| TLS and mutual TLS **into** Spring and native services of an environment (`server.ssl.*`, `"mtls": true`) | the infrastructure engine | [Security and certificates](/operations/engine/security-and-certificates) |
| verified TLS to an upstream, optional client certificate (mutual TLS), per-upstream CA, host-name pin, rotation by file change, audience-bound token forwarding | orchestrator (`http.upstreams.<name>`) | [Service identity](/security/transport/service-identity) |
| the same for outbound calls, with trust and key stores | Spring (`pso.http.client.services.<name>.tls`) | [Spring HTTP client](/backends/spring/http-client) |
| refusal of plain-http JWKS URLs (loopback excepted) | the JWT guard | [Authentication](/security/authentication) |
| a Compose file that publishes only the orchestrator, bound to `127.0.0.1`, with services on an internal network and verified TLS between the orchestrator and every service | `pso docker:init` | [Docker](/operations/containers/docker) |
| development certificates (a local authority and one certificate per service) and a check of any supplied certificates: authority, dates, keys, names | `pso tls:init --dev`, `pso tls:check` | [Docker](/operations/containers/docker#tls-the-default) |
| an expired or not yet valid authority or client certificate named at orchestrator start-up; a warning under 30 days | orchestrator start-up | [Service identity](/security/transport/service-identity) |
| in production, a non-loopback upstream must use TLS unless `allowPlaintext` is set explicitly | orchestrator start-up | [Service identity](/security/transport/service-identity) |

Certificate-chain and host-name verification cannot be disabled; there is no "insecure" option.

## Certificates

For the environments it creates, the infrastructure engine issues an authority and one certificate per service, renews them and distributes them to the containers ([Security and certificates](/operations/engine/security-and-certificates)). Outside an environment, `pso tls:init --dev` writes development certificates and `pso tls:check` checks certificates you supply. Production certificates come from your own authority.

![PSO Studio Certificates and secrets page: the certificate authority and the edge, catalog, gateway and identity provider certificates, all ok, with their names, expiry dates and SHA-256 fingerprints; below, the local secrets with their source and length](@/assets/screenshots/studio-certificates.png)

*PSO Studio, Certificates page: every certificate by fingerprint, names and expiry; every secret by source and length. Private keys and secret values never reach the page.*

## Inbound traffic

Two layouts work. The usual one terminates public TLS at a reverse proxy, the generated edge or your platform's load balancer, which enforces HTTPS redirects, and keeps the hop behind it encrypted with the orchestrator's own TLS listener. Where the proxy and the orchestrator share a host, the hop may also be plain HTTP to `127.0.0.1:3000`.

```architecture title="Where TLS starts and ends"
client (client)
  load balancer / reverse proxy (proxy) # HTTPS |
    orchestrator (orchestrator) # TLS (PSO_HTTP_TLS_*), private network |
      services (service) # TLS or mTLS |
```

If the proxy is the TCP peer, tell the orchestrator which addresses are trusted proxies so rate limiting and logs see the real client ([local or distributed rate limiting](/concepts/choices/local-or-distributed-rate-limit)). Restrict who can reach the orchestrator's port with network rules; do not expose it directly.

## Choosing for east-west traffic (orchestrator to services)

| Situation | Choice |
|---|---|
| same host, development | plaintext to loopback is allowed |
| private network, production | TLS is **required** for a non-loopback upstream unless you accept the risk explicitly |
| you want the service to know the caller is the orchestrator | mutual TLS: the orchestrator presents a client certificate |
| you run a service mesh | the mesh may provide mTLS; use `allowPlaintext` only knowingly, since PSO cannot verify what the mesh does |

## Distinguish the layers

Transport encryption protects a hop. It is not end-to-end application encryption: any intermediary that terminates TLS (including the orchestrator) sees the plaintext. PSO makes no end-to-end encryption claim.

## Common mistakes

- Exposing port 3000 directly to the internet.
- Setting `allowPlaintext` to silence a production start-up error instead of configuring TLS.
- Assuming a proxy that terminates TLS also gives the orchestrator the client address: it does only if you configure trusted proxies.

## Troubleshooting

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| start-up fails with "production requires TLS to non-loopback upstreams" | a remote upstream is plaintext and `PSO_ENV=production` | the `error` field of the log line | configure TLS for the upstream; use `allowPlaintext: true` only when something else encrypts the hop |
| the same address starts in development | the rule is for production; loopback and development are exempt | `PSO_ENV` | none: this is by design |
| `PSO_SEC_JWKS_INSECURE` | the JWKS URL uses plain http to a non-loopback host | the `detail` field | use https |

Both refusals were reproduced and are shown, with the exact log lines, in [Why the orchestrator refuses to start](/reference/startup-failures).

## Next steps

- [Service identity and mTLS](/security/transport/service-identity)
- [Secure routing](/security/secure-routing)
