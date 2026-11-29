# {{name}}

The application shell (FEI, Angular) of this workspace: layout, navigation, sign-in and session, the middleware pipeline, notifications, and the
single connection to the orchestrator (`{{orchestrator}}`). Microfrontends (MEIs) are rendered inside it, whatever their framework (React, Angular or Vue): each runs with its own runtime, mounted through the framework-neutral lifecycle. The sources are compiled ahead of time by the Angular compiler (ngc) into .pso/ngc before Rspack bundles them; never edit .pso.

```bash
npm install
pso frontend:dev            # from the workspace: starts this shell and every registered MEI
npm run dev                 # this shell only (port {{port}})
npm run build               # production build into dist/
```

What you edit: `FEI.pso.ts` (identity, security, middleware order, registered MEIs), `ROUTES.pso.ts` (routes of the shell), `src/layouts`
(the shell), `src/components`, `src/pages`, `src/security`, `src/middlewares` (your own navigation middleware).

What the framework manages: Module Federation, route plumbing, the runtime configuration and `.pso/generated` (never edit it).

Security notes: the access token lives in memory only and is never given to a MEI; navigation checks in the browser are a user
experience, the orchestrator enforces access. Read the documentation page "FEI security" before changing the sign-in.
