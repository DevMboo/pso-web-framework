---
title: Controllers
description: Decorated classes that implement endpoints - the decorators, what an action may return or throw, the real answers for each case, and how a controller relates to the registry and to services.
order: 5
keywords: [controller, decorators, HttpError, Param, Query, Body, return value, status codes]
related: [orchestrator/routes, orchestrator/requests/dto-validation, orchestrator/services-and-providers, concepts/choices/controller-or-service, reference/error-standard]
---
:::include file="examples/users-nestjs/controllers/users.controller.ts" tech="nestjs" title="src/modules/users/controllers/users.controller.ts"

:::include file="examples/users/controllers/users.controller.ts" tech="pso" title="src/modules/users/controllers/users.controller.ts"

| | NestJS (`@nestjs/common`) | PSO (`@pso/http`) |
|---|---|---|
| class and path prefix (**exposes nothing**) | `@Controller("/users")` | `@Controller()` and `@RestController("/users")` |
| method and path | `@Get("/")`, `@Post`, `@Put`, `@Patch`, `@Delete` | the same names |
| path or query value, as text | `@Param("id")`, `@Query("page")` | the same |
| the same, converted and checked | `@Query("page", check({ type: "integer", min: 1 }))` | `@Query("page", { type: "integer", min: 1 })` |
| JSON body, checked against a `@Dto` class | `@Body() body: CreateUserDto` | `@Body(CreateUserDto) body: CreateUserDto` |
| JSON body without rules | refused at start-up (`PSO_DTO_REQUIRED`) | `@Body()` |
| the verified caller | `@CurrentPrincipal()` of `@pso/nestjs` | `@CurrentPrincipal()` of `@pso/security` |
| pass the request on to a service | `relay()` of `@pso/nestjs` | `Upstream.forward` with `@Req()` and `@Res()` |

More about the NestJS form: [NestJS controllers and providers](/orchestrator/nestjs/controllers). The rules of a body: [DTO validation](/orchestrator/requests/dto-validation).

A controller **describes** actions. Whether one is reachable is decided by `ROUTES.pso.ts` ([why](/concepts/why/why-routes-pso-mandatory)).

## What an action returns, and what the client gets

The runtime serializes the return value as JSON: `201` for `POST`, `200` otherwise. An action can also throw. The answers are the same in both orchestrators, verified in a real run of each (a controller with these actions, called with a valid token):

| The action does | The client gets |
|---|---|
| `return [{ id: "1", total: 10 }, ...]` | `200`, `[{"id":"1","total":10},{"id":"2","total":25}]` |
| `return { id, found: true }` for `GET /orders/42` | `200`, `{"id":"42","found":true}` (a path parameter arrives as the string `"42"`) |
| `return { created: true }` from a `@Post` | `201`, `{"created":true}` |
| `return undefined` | `200`, the body `null` |
| `throw new HttpError(404, "not_found")` | `404 application/problem+json`, `"code":"PSO_HTTP_NOT_FOUND"`, the standard detail |
| `throw new HttpError(418, "I am a teapot")` | `418 application/problem+json`, `"code":"PSO_HTTP_ERROR_418"`, `"detail":"I am a teapot"` |
| `throw new Error("database password is hunter2")` | `500 application/problem+json`, `"code":"PSO_INTERNAL_ERROR"`, a generic detail: **the message is never returned** |

```text evidence="expected"
GET /orders/teapot/now
HTTP 418 application/problem+json; charset=utf-8
{"type":"urn:pso:problem:http-418","title":"HTTP 418","status":418,"detail":"I am a teapot","code":"PSO_HTTP_ERROR_418","error":"I am a teapot","instance":"/orders/teapot/now","correlationId":"doc-ctl-0001"}
```

Two rules follow. **The text of an `HttpError` is returned to the client**, so write it for them and never put internal information in it. **An unexpected error is hidden from the client** (the `500` above), and it is **not logged with its message either**: the PSO orchestrator logs the `request ... status=500` line only, and the NestJS one adds the type of the error and the line of your code it came from. Log the cause yourself where you can add context.

## Body errors

| Problem | Status |
|---|---|
| invalid JSON | `400` |
| body larger than `MAX_BODY_BYTES` | `413` |
| body without `Content-Type: application/json` | `415` |
| a `@Body(Dto)` that breaks its rules | `400 PSO_VALIDATION_FAILED` with field errors |

## The unexposed method

`remove()` carries `@Delete("/:id")` but is absent from `ROUTES.pso.ts`: it is dead code until you declare it. This is intentional and tested; a request to it answers `404 PSO_HTTP_NOT_FOUND` (verified). A controller may contain such methods.

## Forwarding to a service

Use `relay()` in NestJS, or inject `Upstream` and forward in PSO; the service must equal the route's `metadata.service`. See [Remote service clients](/orchestrator/connections/upstream-clients).

## Variations

| You want | Write |
|---|---|
| an action that forwards | `pso make:route ... --upstream catalog` writes it |
| an action that composes several services | `pso make:route ... --compose customers,orders` |
| a specific error status | `throw new HttpError(409, "duplicate")` (or let a [filter](/orchestrator/requests/middleware-and-filters) shape it) |

The method decorators `@Put`, `@Patch` and `@Delete` use the same registration rule as `@Get` and `@Post`. A write action must be listed in `ROUTES.pso.ts` with its full path, method, action name and security policy. To activate the example `remove()` above, add its route with `pso make:route users remove --method DELETE --path /:id` (guarded by default).

## Diagnosis

If an action answers `404`, run `pso routes:list` before debugging its body. If start-up reports a method or path mismatch, compare the registry with the controller prefix and decorator, including the leading slash. An exception you did not convert to `HttpError` becomes the generic `500` above; reproduce it and log it yourself.

## Common mistakes

- Putting business logic in the controller ([controller or service?](/concepts/choices/controller-or-service)).
- Throwing `HttpError` with an internal message.
- In the PSO orchestrator, expecting `@Body() dto: CreateUserDto` to validate: pass the class to the decorator. In NestJS, importing the DTO with `import type`: the rules are lost and start-up refuses the route.
- Adding `@Get` and expecting the endpoint to exist.

## Generate

```bash
pso make:controller users
pso make:route users findAll --method GET --path / --public
```

## Next steps

- [Routing](/orchestrator/routes)
- [Validate request bodies](/orchestrator/requests/dto-validation)
- [Services and providers](/orchestrator/services-and-providers)
