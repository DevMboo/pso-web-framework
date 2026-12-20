# pso-frontend-min

**Responsibility: manual validation of the frontend toolchain: one FEI (application shell) and one MEI (microfrontend), build, publish and
retention.**

A FEI talks only to the orchestrator, so the workspace has one, made with `--template empty`: no service, no database, no protected route.

```bash
pso create workspace pso-frontend-min
pso create orchestrator gateway --template empty
pso create fei shop
pso create mei catalog --host shop
pso fei:register catalog
```

The only edit after generation: the `@pso/*` dependencies of the three `package.json` files point at `packages/<pkg>` with a relative
`file:` path instead of `vendor/` tarballs or absolute paths (see [the fixtures rules](../README.md#rules)).

It pins `postcss` 8.5.35 and `@module-federation/enhanced` 2.9.7, the versions the 0.3.1 security fix brought to the generator.

## Prerequisites

Node.js 24 and the PSO CLI of this checkout (`node packages/cli/bin/pso.js`, or an installed `pso`).

## Run it

```bash
cd support/fixtures/pso-frontend-min
(cd frontends/fei-shop && npm install) && (cd frontends/modules/mei-catalog && npm install)
pso frontend:build mei-catalog
pso frontend:build fei-shop

# publish to a folder outside the repository (published sites are generated content)
pso frontend:publish fei-shop --site <dir>        # the FEI first: a MEI is checked against its host
pso frontend:publish mei-catalog --site <dir>
pso frontend:prune --site <dir> --retain 2        # keeps the newest 2, plus the active and the previous release

pso frontend:dev                                  # development servers of the shell and its MEI
```

Verified on 2026-12-20: both builds succeed; publishing the MEI before the FEI is refused ("no FEI release is active on this site"),
then both publish; `frontend:prune` with a single release removes nothing. To exercise retention, raise the version in a project's
`package.json`, build and publish again a few times.
