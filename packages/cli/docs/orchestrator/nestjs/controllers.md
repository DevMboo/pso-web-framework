---
title: NestJS controllers and providers
description: How to write a controller, validated parameters, a body and a call to a service in the NestJS orchestrator, and what start-up refuses.
order: 2
keywords: [nestjs, controller, provider, injectable, check, uuid, relay, dto, UpstreamClient]
related: [orchestrator/nestjs/overview, orchestrator/routes, orchestrator/requests/dto-validation, orchestrator/connections/upstream-clients]
---
A controller uses the decorators of `@nestjs/common`. `@Controller()` carries the path of the module, and each method the rest of it.

```ts title="src/modules/products/controllers/product.controller.ts"
import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { created } from "@pso/http";
import { check, uuid } from "@pso/nestjs";
import { CreateProductDto } from "../dto/request/create-product.dto";
import { ProductService } from "../services/product.service";

@Controller("/products")
export class ProductController {
  constructor(private readonly products: ProductService) {}

  @Get("/")
  list(@Query("page", check({ type: "integer", min: 0, default: 0 })) page: number) {
    return this.products.list({ page, size: 20 });
  }

  @Get("/:id")
  find(@Param("id", uuid()) id: string) {
    return this.products.find(id);
  }

  @Post("/")
  async create(@Body() body: CreateProductDto) {
    const product = await this.products.create(body);
    return created(product, `/products/${product.id}`);
  }
}
```

The method is reachable only after its route is declared, with its policy:

```ts title="src/modules/products/routes/ROUTES.pso.ts"
import { defineRoutes } from "@pso/http";
import { ProductController } from "../controllers/product.controller";

export default defineRoutes({
  routes: [
    { method: "GET", path: "/products/:id", controller: ProductController, action: "find", security: { guard: "jwt", scopes: ["products:read"] }, metadata: { service: "catalog" } },
  ],
});
```

## Where each decorator comes from

| Name | Import from |
|---|---|
| `Controller`, `Get`, `Post`, `Put`, `Patch`, `Delete`, `Body`, `Param`, `Query`, `Injectable` | `@nestjs/common` |
| `check`, `uuid`, `relay`, `CurrentPrincipal` | `@pso/nestjs` |
| `Dto` and its field rules, `HttpError`, `created`, `noContent`, `UpstreamClient`, `defineRoutes` | `@pso/http` |
| `defineModule` | `@pso/core` |

A parameter decorator of `@pso/http` in a NestJS controller stops start-up (`PSO_NESTJS_PARAMETER`), because NestJS would pass `undefined`.

## Input

- **Path and query values** are text until you check them. `check()` takes the rules of the PSO orchestrator (`type`, `min`, `max`, `maxLength`, `pattern`, `default`); `uuid()` is the common case. A broken rule is a `400` problem and the method does not run.
- **A body** is a class with `@Dto()` ([rules](/orchestrator/requests/dto-validation)). Import the class itself: with `import type` the rules are lost, and start-up refuses the route (`PSO_DTO_REQUIRED`). Unknown members are refused.

## Calls to services

A provider owns the call, and the controller never knows an address. `UpstreamClient` finds the service by its workspace name, and adds TLS, the correlation id and the trace. The caller's token travels only with `credentials: "caller"`.

```ts title="src/modules/products/providers/product.provider.ts"
import { Injectable } from "@nestjs/common";
import { UpstreamClient } from "@pso/http";
import type { ProductRecord } from "../contracts/product.contract";

@Injectable()
export class ProductProvider {
  constructor(private readonly client: UpstreamClient) {}

  find(id: string): Promise<ProductRecord> {
    return this.client.get<ProductRecord>("catalog", "/products/:id", { params: { id }, credentials: "caller" });
  }
}
```

List the class in `providers` of `MODULE.pso.ts`. The route must name the service in `metadata.service` or `metadata.services`; a call to another one is refused and nothing is sent.

When a route only passes the request on, `relay()` answers with the status and the JSON body of the service. It is what `pso make:route --upstream` writes:

```ts
return relay(this.services, "catalog", "GET", "/products/:id", { params: { id }, query, credentials: "caller" });
```

A `400`, `404` or `409` of the service keeps its status. Any other failure is a `502`, `503` or `504` problem without details of the service.

`relay()` also sends a DTO that has files, and `relayDownload()` returns a file of the service ([file uploads and downloads](/orchestrator/requests/file-uploads)).

## Common mistakes

| What you see | Cause | Fix |
|---|---|---|
| `PSO_NESTJS_PARAMETER` at start-up | `@Body`, `@Param` or `@Query` imported from `@pso/http` | import it from `@nestjs/common` |
| `PSO_DTO_REQUIRED` at start-up | the body is an interface, or was imported with `import type` | use the class with `@Dto()` |
| `PSO_ROUTE_005` in `pso validate` | the path in `ROUTES.pso.ts` is not the `@Controller()` path plus the method path | make them equal |
| `500` with `PSO_UPSTREAM_POLICY` | the route does not name the service it calls | add it to `metadata.services` |
| `401` from the service | the call has no `credentials: "caller"` | add it |

## Next steps

- [Generators and CRUD](/orchestrator/nestjs/generators-and-crud)
- [Routing](/orchestrator/routes)
