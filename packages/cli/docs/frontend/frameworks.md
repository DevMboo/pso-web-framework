---
title: React, Angular and Vue
description: A shell (FEI) and its microfrontends (MEI) can each be written with React (default), Angular or Vue, in any combination. How each framework is built on the PSO Rspack and Module Federation pipeline, what the templates contain, and which frameworks were evaluated and not adopted.
order: 3
status: implemented
keywords: [react, angular, vue, framework, rspack, module federation, ngc, aot, vue-loader, typescript]
related: [frontend/overview, frontend/declarations, frontend/styling-and-performance, frontend/ship/security]
---
> [!STATUS]
> **Implemented and verified (0.3.0).** All nine shell/microfrontend combinations were built in production mode and exercised in real Chrome, including Angular component styles under the production Content-Security-Policy (`support/scripts/reference/validate-frontend-matrix.mjs`). The Angular and Vue shells were also validated against the real PSO stack: OpenID Connect with PKCE at Keycloak, session restoration, token refresh, sign-out, CRUD through the orchestrator, RFC 9457 problems, PSO Channels and independent microfrontend releases (`support/scripts/reference/validate-ecosystem.mjs`).

```bash
pso create fei admin                          # React (default)
pso create fei backoffice --framework angular
pso create fei portal --framework vue
pso create mei billing --register             # same framework as its shell
pso create mei reports --framework vue --host fei-backoffice --register   # a Vue microfrontend in the Angular shell
```

A microfrontend uses its shell's framework unless `--framework` says otherwise, and React is the fallback. The framework is recorded in `FEI.pso.ts` / `MEI.pso.ts` (`framework: "angular"`) and in `pso.workspace.json`. An unknown value is refused before anything is written.

### In your framework

The examples follow the frontend chosen at the top of the page. A shell, then the module a microfrontend exposes to any shell: the
routes come from `ROUTES.pso.ts` (generated into `.pso/generated/mei`), and the host owns the browser history and the session.

```bash tech="react"
pso create fei admin
pso create mei billing --host fei-admin --register
```

```bash tech="angular"
pso create fei admin --framework angular
pso create mei billing --host fei-admin --register
```

```bash tech="vue"
pso create fei admin --framework vue
pso create mei billing --host fei-admin --register
```

```typescript tech="react" title="src/module.tsx"
import { createMeiModule } from "@pso/frontend-react";
import mei from "../.pso/generated/mei";
import "./styles/index.css";

export default createMeiModule(mei);
```

```typescript tech="angular" title="src/module.ts"
import { createMeiModule } from "@pso/frontend-angular";
import mei from "../.pso/generated/mei";
import { MeiRoot } from "./app/root.component";
import { DeniedPage, NotFoundPage } from "./app/pages";

// each mount is its own Angular application (zoneless, signals): add providers of this domain with `providers: [...]`
export default createMeiModule({ ...mei, root: MeiRoot, pages: { NotFound: NotFoundPage, Denied: DeniedPage } });
```

```typescript tech="vue" title="src/module.ts"
import { createMeiModule } from "@pso/frontend-vue";
import mei from "../.pso/generated/mei";
import "./styles/index.css";

// each mount is its own Vue application: add plugins (Pinia, i18n...) with `install(app)`
export default createMeiModule(mei);
```

## How each framework is built

PSO keeps **one build pipeline**: Rspack with Module Federation, hashed assets, Subresource Integrity, signed release manifests, independent releases and rollback. Vite and Axios are not used, and nothing is added behind your back.

| | React | Angular | Vue |
|---|---|---|---|
| Version | 18.3 | 22.3 (zoneless, signals, standalone components) | 3.5 + vue-router 5 |
| Compilation | SWC | **ahead of time by the project's own Angular compiler** (`ngc`) into `.pso/ngc`, then bundled; Angular's packages are finished by the official Angular linker | `vue-loader` (single-file components), SWC for TypeScript |
| Type checking | `tsc` | `ngc --noEmit` with strict templates (TypeScript 6.0, the range Angular requires) | `vue-tsc` |
| Bindings | `@pso/frontend-react` | `@pso/frontend-angular` (decorator-free: works with the project's compiler) | `@pso/frontend-vue` |

Under the dev server, a watching `ngc` keeps Angular's output current and Rspack reloads from it. Shared dependencies (the framework runtime, its router and the PSO bindings) are Module Federation singletons when the shell provides them. A microfrontend of another framework brings and keeps its own runtime.

## What the templates contain

Each shell template has the layout (header, navigation, breadcrumbs, theme, notifications, connection state), the sign-in page (OpenID Connect, or a pasted development token in development builds), the access-denied, not-found, unavailable-microfrontend and crash pages, and the outlet where microfrontends mount. Each microfrontend template has a list page and a detail page (`/:id`) that call the orchestrator through the shared context, a service module, a model and tests. Icons are inline SVG from the same set in every framework, never emoji.

**Angular component styles and the Content-Security-Policy.** Normal Angular styling works: inline `styles`, an external `styleUrl`/`styleUrls` (compiled into the component by `ngc`) and Angular's emulated encapsulation. Angular puts component styles in `<style>` elements, and the production policy has no `'unsafe-inline'`. PSO therefore uses Angular's supported CSP mechanism, a **per-response nonce**: the shell's entry page carries `<meta name="pso-csp-nonce" content="__PSO_CSP_NONCE__">`, the PSO site (nginx) replaces the placeholder with a fresh 128-bit `$request_id` for each response, and the same response allows `style-src 'self' 'nonce-…'`. The Angular bindings read the nonce (`CSP_NONCE`) for the shell and for every Angular microfrontend, whatever the shell's framework. Scripts stay `'self'` only, because the nonce is never valid for scripts. Encapsulation keeps component styles inside their component, and other microfrontends are not affected.

Limit: the nonce is only issued by the PSO site (the generated nginx configuration, the deployment agent and `pso frontend:nginx`). If the shell is served by another web server, that server must do the same substitution, or Angular component styles are refused by its policy. On a server whose deployment agent was installed by 0.2 (`pso agent:status` reports agent 0.2.0), run `pso agent:upgrade --yes` before publishing the shell: the 0.2 agent serves 0.3 shells, but without the nonce. The 0.3 agent speaks the same protocol, keeps the server's identity, clients and deployments, and `pso agent:rollback` returns to the previous build.

## Limits: frameworks evaluated and not adopted

| Framework | Why it is not offered |
|---|---|
| Svelte / SvelteKit | its official toolchain is Vite-based; the Rspack path is a community loader. A Svelte microfrontend can still be written against the [lifecycle contract](/frontend/lifecycle-contract) |
| Lit / web components | no router or application conventions to generate. Lit fits inside any of the three frameworks |
| Next.js, Nuxt | server-rendering frameworks with their own server, router and deployment model. They conflict with a static, independently released microfrontend loaded by a shell |
