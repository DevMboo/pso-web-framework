---
title: Fastify controllers and plugins
description: How to write a controller in the Fastify orchestrator, use the request and the reply of Fastify, call a service and register plugins without opening a route.
order: 2
keywords: [fastify, controller, plugin, hook, configure, FastifyRequest, FastifyReply, relay]
related: [orchestrator/fastify/overview, orchestrator/controllers, orchestrator/routes, orchestrator/requests/dto-validation, orchestrator/connections/upstream-clients]
---
A controller uses the decorators of `@pso/http`, as in the [PSO orchestrator](/orchestrator/controllers). `@RestController()` carries the path of the module, and each method the rest of it.

```ts title="src/modules/products/controllers/product.controller.ts"
import { Body, Controller, created, Get, Param, Post, RestController } from "@pso/http";
import { CreateProductDto } from "../dto/request/create-product.dto";
import { ProductService } from "../services/product.service";

@Controller()
@RestController("/products")
export class ProductController {
  constructor(private readonly products: ProductService) {}

  @Get("/:id")
  find(@Param("id", { type: "string", maxLength: 36 }) id: string) {
    return this.products.find(id);
  }

  @Post("/")
  async create(@Body(CreateProductDto) body: CreateProductDto) {
    const product = await this.products.create(body);
    return created(product, `/products/${product.id}`);
  }
}
```

Each method also needs its entry in `ROUTES.pso.ts`, with a guard or `public: true` ([routing](/orchestrator/routes)). Two things are stricter than in the PSO orchestrator: every body names its DTO, and a query value given twice is a `400`.

## The request and the reply

`@Req()` gives the request of Fastify and `@Res()` its reply. Most methods need neither: return a value, or `created()`, `noContent()` or `withStatus()`.

```ts
@Get("/export")
export(@Req() req: FastifyRequest, @Res() reply: FastifyReply) {
  return reply.header("x-source", req.url).send({ done: true });
}
```

Guards, middleware, filters and interceptors in `src/.app` receive the request and response of Node.js, as in every PSO orchestrator.

## Pass a request on

`relay()` answers with the status and the JSON body of a service. `pso make:route --upstream` writes it:

```ts
return relay(this.services, "catalog", "GET", "/products/:id", { params: { id }, query: req.query as Record<string, unknown>, credentials: "caller" });
```

A `400`, `404` or `409` of the service keeps its status. Any other failure is a `502`, `503` or `504` problem without details of the service. The route must name the service in `metadata.service`.

`relay()` also sends a DTO that has files, and `relayDownload()` returns a file of the service ([file uploads and downloads](/orchestrator/requests/file-uploads)).

## Plugins and hooks

`configure` runs once, before the routes are registered:

```ts title="src/main.ts"
import compress from "@fastify/compress";
import { startOrchestrator } from "@pso/fastify";

void startOrchestrator({
  appDir: __dirname,
  port: 3000,
  configure: async (app) => { await app.register(compress); },
});
```

- A plugin sees only requests that `ROUTES.pso.ts` declares. It cannot open a route, and the rate limit of the address was already applied.
- `onSend` sees the answers of your methods. The problems of PSO (`401`, `403`, `400` and others) are written directly, and it does not see them.
- The body is read only after the policy accepts the caller. In hooks before the method, `request.body` is empty.
- An error of a plugin becomes a problem without its message; the log has the cause.

## Common mistakes

| What you see | Cause | Fix |
|---|---|---|
| `PSO_DTO_REQUIRED` at start-up | `@Body()` without a class | `@Body(CreateProductDto)` |
| `PSO_FASTIFY_CREATE` at start-up | a plugin or a constructor failed | the message names the cause |
| `404` on a route of a plugin | no `ROUTES.pso.ts` declares it | write a controller and declare the route |
| `500` with `PSO_UPSTREAM_POLICY` | the route does not name the service it calls | add it to `metadata.services` |

## Next steps

- [Generators](/orchestrator/nestjs/generators-and-crud): the same commands work here
- [DTO validation](/orchestrator/requests/dto-validation)
