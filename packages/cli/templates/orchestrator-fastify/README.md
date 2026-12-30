# {{name}}

Fastify orchestrator (TypeScript, Node.js 24) that follows the rules of PSO: the single public entry point of the workspace. It
authenticates callers, validates their input, authorizes each route and calls the microservices through PSO service discovery. It does not
own data: there is no database, entity, repository or migration here.

Fastify receives the requests and sends the answers; the controllers use the decorators of `@pso/http`. What exists, and who may call it, is decided by `MODULE.pso.ts` and
`ROUTES.pso.ts`: a controller method that no `ROUTES.pso.ts` declares is not reachable, and the application does not start when a
declaration and its controller disagree.

## Structure

```text
src/
├── .app/                     application-wide components, named by routes
│   ├── guards/               *.guard.ts         authentication (jwt.guard.ts: the framework JWT guard)
│   ├── middlewares/          *.middleware.ts    run before the action
│   ├── interceptors/         *.interceptor.ts   run around the action
│   └── filters/              *.filter.ts        error filters
├── modules/                  business functionality, one directory per module
│   └── <module>/
│       ├── MODULE.pso.ts     what the module owns: controllers, providers, exports, imports
│       ├── routes/ROUTES.pso.ts   the endpoints it exposes and their access policy
│       ├── controllers/      validated input, delegation, status codes
│       ├── services/         orchestration of an operation
│       ├── providers/        calls to microservices (UpstreamClient)
│       ├── contracts/        the microservice API the module depends on
│       ├── dto/              request bodies (@Dto) and responses
│       └── mappers/          microservice record -> public response
├── shared/                   reusable code that belongs to no single module
└── main.ts                   starts the application; nothing else
tests/                        tests (npm test)
```

## Generate code

```bash
pso make:crud <resource> --service <service> --orchestrator      # a whole resource, in the service and here
pso make:module <module>                                         # then make:controller, service, provider, dto, mapper, contract
pso make:route <module> <action> --method GET --path /:id --scopes a:read --upstream <service>
pso make:guard <name>                                            # also middleware, interceptor, filter, config, decorator
pso frontend:contracts                                           # the types of these routes, for the frontends
```

A generator that changes a declaration validates it and writes nothing when the result would be inconsistent. A route with a body names
its DTO (`--dto <name>`).

## A module, by hand

`src/modules/suppliers/providers/suppliers.provider.ts`

```ts
import { Injectable, UpstreamClient } from "@pso/http";

export interface Supplier { id: string; sku: string; name: string; price: string }

@Injectable()
export class SuppliersProvider {
  constructor(private readonly upstream: UpstreamClient) {}
  find(id: string): Promise<Supplier> { return this.upstream.get<Supplier>("catalog", "/suppliers/:id", { params: { id }, credentials: "caller" }); }
  create(body: { sku: string; name: string; price: string }): Promise<Supplier> { return this.upstream.post<Supplier>("catalog", "/suppliers", body, { credentials: "caller" }); }
}
```

`src/modules/suppliers/dto/request/create-supplier.request.ts`

```ts
import { Dto, MaxLength, MinLength, Pattern, Required, StringField } from "@pso/http";

@Dto()
export class CreateSupplierRequest {
  @Required() @StringField() @MinLength(3) @MaxLength(64) sku!: string;
  @Required() @StringField() @MinLength(1) @MaxLength(120) name!: string;
  @Required() @StringField() @Pattern(/^\d{1,10}(\.\d{1,2})?$/) price!: string;
}
```

`src/modules/suppliers/controllers/suppliers.controller.ts`

```ts
import { Body, Controller, Get, Param, Post, RestController } from "@pso/http";
import { CreateSupplierRequest } from "../dto/request/create-supplier.request";
import { SuppliersProvider } from "../providers/suppliers.provider";

const ID = { type: "string", pattern: /^[0-9a-fA-F-]{36}$/ } as const;

@Controller()
@RestController("/suppliers")
export class SuppliersController {
  constructor(private readonly suppliers: SuppliersProvider) {}
  @Get("/:id") find(@Param("id", ID) id: string) { return this.suppliers.find(id); }
  @Post("/") create(@Body(CreateSupplierRequest) body: CreateSupplierRequest) { return this.suppliers.create(body); }
}
```

`src/modules/suppliers/routes/ROUTES.pso.ts`

```ts
import { defineRoutes } from "@pso/http";
import { SuppliersController } from "../controllers/suppliers.controller";

export default defineRoutes({
  routes: [
    { method: "GET", path: "/suppliers/:id", controller: SuppliersController, action: "find", security: { guard: "jwt", scopes: ["suppliers:read"] }, metadata: { service: "catalog" } },
    { method: "POST", path: "/suppliers", controller: SuppliersController, action: "create", security: { guard: "jwt", scopes: ["suppliers:write"] }, metadata: { service: "catalog" } },
  ],
});
```

`src/modules/suppliers/MODULE.pso.ts`

```ts
import { defineModule } from "@pso/core";
import routes from "./routes/ROUTES.pso";
import { SuppliersController } from "./controllers/suppliers.controller";
import { SuppliersProvider } from "./providers/suppliers.provider";

export default defineModule({
  name: "suppliers",
  controllers: [SuppliersController],
  providers: [SuppliersProvider],
  imports: [],
  exports: [],
  routes,
});
```

A route names every service it calls (`metadata.service` or `metadata.services`): a call to another one is refused. A route without
`security` stops the application; `security: { public: true }` is the only open door. `pso validate` and `pso routes:list` check and show
all of it without starting anything.

## Fastify plugins and hooks

```ts
void startOrchestrator({ appDir: __dirname, port: {{port}}, configure: async (app) => { await app.register(compress); } });
```

A plugin sees the requests of declared routes only. A route it registers answers 404, because `ROUTES.pso.ts` does not declare it. An action
receives the request and the reply of Fastify with `@Req() req: FastifyRequest` and `@Res() reply: FastifyReply`.

## Real time, events and files

| You need | Commands |
|---|---|
| to tell the browser that something happened | `pso make:channel`, then inject `ChannelPublisher` of `@pso/channels` |
| to publish or consume events (Redis, RabbitMQ, Kafka) | `pso dispatch:install <provider>`, `pso make:dispatch-event`, `pso make:dispatch-handler`; inject `Dispatch` of `@pso/dispatch` |
| to deliver the events of the services to the browser | `pso channels:enable --service <name>`, for the service and for this orchestrator |
| to receive a file for a service | `pso make:dto <module> photo --fields "image:file:mime=image/png:size=5MB"`, then `pso make:route ... --upstream <service> --dto photo` |
| to return a file of a service | `pso make:route ... --upstream <service> --download --max-download 20MB` |

## Run

```bash
npm install
pso dev                       # every service of the workspace, this orchestrator included
npm test                      # tests in tests/
```
