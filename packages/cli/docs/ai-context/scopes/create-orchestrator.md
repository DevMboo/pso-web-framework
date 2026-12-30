---
title: Task: create an orchestrator
description: Exact steps to add the Node.js orchestrator to a workspace.
order: 20
scope: create-orchestrator
base: false
requires: [orchestrator]
keywords: [ai, task, orchestrator]
---
1. Work in the workspace root (the folder with `pso.workspace.json`). If there is none: `pso create workspace <name>` then `cd <name>`.
2. `pso create orchestrator <name>` (kebab-case) creates a NestJS orchestrator. Add `--runtime fastify` only when the user asks for Fastify. Add `--runtime pso` for the original PSO orchestrator: needed when the application uses Channels, Dispatch or file uploads in the orchestrator. The steps and the generators are the same. A workspace may have several orchestrators; if one exists, create another only when the user asks for a separate public API (more capacity is replicas, a new resource is a module). With several, name the target: `--orchestrator <name>` (`make:crud`: `--orchestrator=<name>`). It creates the official modular structure with the reference `products` module, bound to the service that serves `/products` (`--crud-service <svc>` when several do; `--template empty` for no example; `--structure legacy`, PSO orchestrator only, if the user asks for the 0.1 layout).
3. In the new folder: `npm install`.
4. `pso validate` must print `OK`.
5. Guarded routes need no configuration for local development: `pso dev` gives the orchestrator a development identity in a workspace without `pso.infra.json`, and `pso dev:token` signs a test token. Do not create keys or a `.env` with `PSO_JWT_*` for that. For a real identity provider, follow the configure-jwt scope (ask the user for the issuer and audience; never invent values).
6. Start with `pso dev`, or the whole workspace in Docker: `pso infra:init --identity keycloak --runtime docker` once, then `pso docker:up --vendor` (`--vendor` is needed for image builds with an installed CLI). `GET /products/options` is public; the other `products` routes need a token with `products:read` / `products:write`. If no service serves `/products` yet, `pso validate` warns `PSO_CRUD_UNBOUND` and those routes answer `502` until `pso create service` binds them: that is expected, not a bug to work around.

Do not edit `src/main.ts` to add routes. Add modules with `pso make:module`, or a complete resource with `pso make:crud <name> --service <svc> --orchestrator`. Application-wide guards, middlewares, interceptors and filters live in `src/.app/`; never put them in a module unless only that module uses them.
