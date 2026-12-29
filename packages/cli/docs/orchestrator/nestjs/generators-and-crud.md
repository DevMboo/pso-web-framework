---
title: Generators, CRUD and frontend types with NestJS
description: The commands that write NestJS code, a whole resource from the database to the public API, the types the frontends use, and what the generators refuse.
order: 3
keywords: [nestjs, make:crud, make:module, make:route, crud:bind, frontend:contracts, generators]
related: [orchestrator/nestjs/controllers, concepts/structure/generators, concepts/structure/reference-crud, frontend/getting-started]
---
The commands are the ones of every PSO orchestrator. They read `pso.workspace.json` and write the NestJS form when the orchestrator is a NestJS one.

## A whole resource

`pso create orchestrator` includes the reference **Product CRUD**: the module that validates, authorizes and calls the service. The first service created with the CRUD is bound to it. One more resource, in the service and in the orchestrator, is one command:

```bash
pso make:crud order --service catalog --orchestrator
pso validate
pso routes:list
```

```text evidence="expected"
GET     /orders                  orders.list           -> catalog        guard:jwt
POST    /orders                  orders.create         -> catalog        guard:jwt
DELETE  /orders/:id              orders.remove         -> catalog        guard:jwt
GET     /orders/:id              orders.find           -> catalog        guard:jwt
PUT     /orders/:id              orders.update         -> catalog        guard:jwt
GET     /orders/options          orders.options                          public
```

The module comes with tests of its mapper, of its provider and of its HTTP behaviour (`200`, `400`, `401`, `403`). To move the module to another service, use `pso crud:bind products --to <service>`.

## A module of your own

```bash
pso make:module billing
pso make:controller billing
pso make:dto billing create-invoice --fields "name:string,total:number"
pso make:route billing create --method POST --path / --scopes billing:write --dto create-invoice
pso make:route billing find --method GET --path /:id --scopes billing:read --upstream catalog
pso make:route billing summary --method GET --path /summary --scopes billing:read --compose catalog
```

| Option of `make:route` | What the method does |
|---|---|
| none | returns a placeholder for you to complete |
| `--upstream <service>` | passes the request on with `relay()` |
| `--compose <a,b>` | receives an `UpstreamClient` that may call those services |

`make:service`, `make:provider`, `make:hook`, `make:mapper`, `make:contract` and `make:client` write into a module. `make:guard`, `make:middleware`, `make:interceptor`, `make:filter`, `make:config` and `make:decorator` write into `src/.app/`. Each change is validated, and undone when the result would be inconsistent.

## Types for the frontends

`pso frontend:contracts` reads the routes, the DTOs and the declared responses of the NestJS controllers, and writes `src/models/contract.generated.ts` in every frontend project:

```ts title="src/services/products.service.ts (a microfrontend)"
import type { PsoApi } from "@pso/frontend";
import { createOperations, type ProductResponse } from "../models/contract.generated.ts";

export const productsService = (api: PsoApi) => {
  const operations = createOperations(api);
  return {
    findAll: async (): Promise<ProductResponse[]> => (await operations.call("GET /products")).items,
    findById: (id: string): Promise<ProductResponse> => operations.call("GET /products/:id", { params: { id } }),
  };
};
```

The list of the reference CRUD is a **page** (`items`, `page`, `size`, `totalItems`, `totalPages`), so the service above takes its `items`. The contract is the same whichever orchestrator serves the route.

## Limits: what is refused

| Command | Why | Instead |
|---|---|---|
| `make:route` with a body and no `--dto` | every body is validated | `pso make:dto`, then `--dto <name>` |
| `make:route --download`, a DTO with a `file` field | no file transfer in this orchestrator | an orchestrator created with `--runtime pso` |
| `make:channel`, `channels:enable`, `make:dispatch-event`, `dispatch:install` | no Channels or Dispatch in it | the same |
| `make:resource --method POST` | the command does not know the body | `pso make:crud` |

A refused command changes nothing.

## Next steps

- [Test, run and containers](/orchestrator/nestjs/test-and-run)
- [The reference CRUD](/concepts/structure/reference-crud)
