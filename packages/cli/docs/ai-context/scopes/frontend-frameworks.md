---
title: "Task: build a React, Angular or Vue frontend"
description: Exact rules for shells and microfrontends written with React, Angular or Vue, and for mixing them.
order: 42
scope: frontend-frameworks
base: false
requires: [frontend]
keywords: [ai, task, react, angular, vue, microfrontend, lifecycle]
---
- `pso create fei <name> [--framework react|angular|vue]`; `pso create mei <name> [--framework ...] --register`. A MEI defaults to its shell's framework. Any combination is supported (contract 1.1).
- The shell owns the URL. A MEI never creates a history: no `BrowserRouter`/`createBrowserRouter` (React), no `createWebHistory`/`createRouter` (Vue), no `provideRouter`/`bootstrapApplication` (Angular). The bindings give it a router that follows the shell. `pso frontend:validate` reports `PSO_MEI_OWN_ROUTER`.
- Reach the shared context with `usePsoContext()` (React, Vue: a reactive ref, use `.value`) or `injectPsoContext()` (Angular: a signal, call it). Call the backend only through `context.api` with relative orchestrator paths. Never use Axios or absolute URLs.
- In-MEI links: relative links in React (`relative="path"`), `routerLink` relative in Angular, `useMeiLink()` in Vue. Never hard-code the mount path.
- Angular: standalone components, signals, zoneless, compiled ahead of time by `ngc` (TypeScript 6.0 in Angular projects). Component `styles` / `styleUrl` work under the production CSP through the per-response nonce of the PSO site (`<meta name="pso-csp-nonce">` in the shell entry page, read as `CSP_NONCE` by the bindings); never add `unsafe-inline`.
- Vue: single-file components with `<script setup lang="ts">`. Type-check with `vue-tsc`. Do not add Vite.
- Do not add iframes or expose shell globals. Icons are inline SVG, never emoji.
