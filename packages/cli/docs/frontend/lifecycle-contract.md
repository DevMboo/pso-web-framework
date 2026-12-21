---
title: The microfrontend lifecycle contract
description: Context contract 1.1, the framework-neutral way a shell of any framework loads, mounts, updates and unmounts a microfrontend of any framework. Route synchronization, context updates, error isolation, cleanup and the trust boundary.
order: 4
status: implemented
keywords: [lifecycle, mount, unmount, contract, cross-framework, isolation, history, deep link, trust boundary]
related: [frontend/frameworks, frontend/ship/security, frontend/routing-and-middleware, frontend/ship/releases]
---
> [!STATUS]
> **Implemented and verified (0.3.0)** with unit tests of the host side, the Vue history and the Angular location strategy, and with the nine-combination browser matrix (150 of 150 checks).

A microfrontend module exports `{ kind: "pso-mei-module", name, contract, framework, mount }`. React modules also export `Root`, which a React shell renders in its own tree, as in 0.2. Every other combination goes through `mount`:

```ts
mount(element: HTMLElement, props: {
  context: PsoContext;          // the same frozen context in every framework
  mountPath: string;            // "/customers": the MEI's routes are relative to it
  basePath: string;             // "/" or "/commerce/": only for link hrefs
  location: { pathname; search; hash };   // the application location
  navigate(to, { replace? }): void;       // ask the shell to change the URL
  reportError(error): void;               // ask the shell to show its error page
}): { update(props): void; unmount(): void } | Promise<...>
```

## What the shell guarantees

- **One history.** The shell owns the browser URL. The microfrontend's router (React Router, vue-router, Angular Router) runs on a host-driven history: its own navigation asks the shell (`navigate`), and every change made by the shell, the back and forward buttons or another microfrontend reaches it through `update`. Deep links and reloads work because the location always comes from the shell.
- **Mount once, update often.** Navigating inside a microfrontend and changing the context (theme, session, permissions) call `update`. Nothing is remounted, and the microfrontend's state survives.
- **Failure isolation.** An error while loading, mounting or rendering (`reportError`) replaces only that microfrontend with the shell's error page. A retry loads it again, and the rest of the application keeps working.
- **Cleanup.** `unmount` runs once, destroys the framework application (its router, listeners and subscriptions) and the shell empties the element. The browser matrix ran 30 extra mount and unmount cycles per shell: DOM nodes and listeners returned to the same counts.
- **Navigation pipeline first.** The shell's middleware (authentication, authorization, the microfrontend's own middleware) decides before a microfrontend is loaded. A session without the required scope never downloads its code.

## Compatibility

Contract 1.1 adds the lifecycle to 1.0. A 0.2 React module (contract 1.0, `Root` only) still runs in a React shell. Angular and Vue shells refuse it before running any of its code (`PSO_MEI_CONTRACT_LIFECYCLE` in validation, `incompatible` at load time) and say why.

## Trust boundary

A microfrontend runs in the same page and the same origin as the shell. **It is trusted code that you release**, not a sandbox: the integrity of what is loaded is guaranteed by the approved locations, Subresource Integrity and signed manifests (see [frontend security](/frontend/ship/security)). What the contract limits is what the shell **hands** it. The context is frozen and holds no token, refresh function or session setter. API calls go through the shell's orchestrator client, which keeps the credentials. Global objects of the shell are not exposed. No iframe is used by default.

## What can go wrong

| You see | Cause and fix |
|---|---|
| "exports only a React component (context contract 1.0)" in an Angular or Vue shell | the microfrontend was built with PSO 0.2. Rebuild it with 0.3 (contract 1.1) |
| the microfrontend's page shows, then the shell's error page replaces it | the microfrontend called `reportError` or threw while rendering. The technical detail on the error page has its message |
| a link inside a Vue microfrontend leaves its mount path | build in-MEI links with `useMeiLink()` (Vue) or relative links (`relative="path"` in React, `routerLink=".."` in Angular), never with a hard-coded mount path |
| two copies of a framework runtime in the page | expected when a microfrontend's framework differs from the shell's. Within one framework, keep the versions of the shared singletons compatible (`pso frontend:validate` checks the manifests) |
