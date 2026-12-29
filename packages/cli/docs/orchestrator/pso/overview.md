---
title: PSO orchestrator
description: The original orchestrator of PSO Web, --runtime pso - what it adds to the NestJS one, how to create and run it, and when to choose it.
order: 1
keywords: [pso orchestrator, runtime pso, create orchestrator, channels, dispatch, file uploads, "@pso/http"]
related: [orchestrator/nestjs/overview, orchestrator/architecture, orchestrator/controllers, orchestrator/connections/channels, orchestrator/requests/file-uploads]
prerequisites: [A PSO workspace (pso create workspace), Node.js 24 or newer]
---
The PSO orchestrator runs on `@pso/http`, without another framework. Ask for it with `--runtime pso`:

```bash
pso create workspace shop
cd shop
pso create orchestrator gateway --runtime pso
pso create service catalog
pso dev --install
```

`pso.workspace.json` records it as `"runtime": "node"`, `"role": "orchestrator"`, without `framework`. An orchestrator created before the NestJS one existed is a PSO orchestrator, and nothing changes in it.

## When to choose it

| You need, in the orchestrator | Page |
|---|---|
| real-time messages to the browser | [Channels](/orchestrator/connections/channels) |
| to receive and return files | [File uploads and downloads](/orchestrator/requests/file-uploads) |
| to publish or consume events | [PSO Dispatch](/dispatch/overview) |
| to pass a request on as a stream, without reading it | `Upstream.forward` ([service clients](/orchestrator/connections/upstream-clients)) |
| the 0.1 project layout | `--structure legacy` |

For anything else both orchestrators do the same, with the same modules, routes, security, generators and container. The [comparison](/orchestrator/architecture#which-orchestrator) lists every difference.

## What a controller looks like

:::include file="examples/users/controllers/users.controller.ts" title="src/modules/users/controllers/users.controller.ts"

`@Controller()` marks the class and `@RestController("/users")` gives the path. `@Body(CreateUserDto)` receives the class that has the rules. As in every PSO orchestrator, a method exists for a client only when `ROUTES.pso.ts` declares it.

## Move from one to the other

PSO has no command that converts an orchestrator. A workspace may have both, so move one module at a time:

1. create the new orchestrator beside the old one;
2. generate the module there (`pso make:crud`, `pso make:module`), or copy it and rewrite its controllers and the import of `@Injectable` ([the two forms](/orchestrator/controllers));
3. run `pso validate` and compare `pso routes:list`;
4. point the frontends at the new one (`orchestrator.service` in `FEI.pso.ts`).

`MODULE.pso.ts`, `ROUTES.pso.ts`, the DTOs, the mappers and the contracts do not change.

## Common mistakes

- Creating the orchestrator without `--runtime pso` and then running `pso channels:enable`: the NestJS orchestrator refuses it.
- Importing `@nestjs/common` here. The decorators of this orchestrator come from `@pso/http`.

## Next steps

- [Controllers](/orchestrator/controllers) and [routing](/orchestrator/routes)
- [Your first orchestrator](/getting-started/first-orchestrator)
