# Reference CRUD: Products (orchestrator module)

`pso create orchestrator gateway` generated the `products` module: the public product API of the workspace, bound to the
microservice **products** (the binding is `PRODUCT_SERVICE` in `contracts/product.contract.ts` and
`metadata.services` in `routes/ROUTES.pso.ts`; `pso crud:bind products --to <service>` changes both).

## Request lifecycle

```text
client / FEI / Studio
  -> ROUTES.pso.ts            route declared? public or jwt + scope (products:read / products:write)
  -> guard + DTO validation    400 before any code runs
  -> ProductController        controllers/product.controller.ts
  -> ProductService           services/product.service.ts
  -> ProductProvider          providers/product.provider.ts  (UpstreamClient: discovery of "products", TLS/mTLS, caller token, correlation id)
  -> products: ProductController -> ProductService -> ProductRepository -> PostgreSQL
```

## Endpoints

| Method | Path | Access |
|---|---|---|
| GET | `/products/options` | public (answered by the orchestrator alone) |
| GET | `/products` | `products:read` |
| GET | `/products/:id` | `products:read` |
| POST | `/products` | `products:write` |
| PUT | `/products/:id` | `products:write` |
| DELETE | `/products/:id` | `products:write` |

## Files

- `docs/api/products.collection.json`
- `src/modules/products/MODULE.pso.ts`
- `src/modules/products/contracts/product.contract.ts`
- `src/modules/products/controllers/product.controller.ts`
- `src/modules/products/dto/request/create-product.dto.ts`
- `src/modules/products/dto/request/update-product.dto.ts`
- `src/modules/products/dto/response/product-page.dto.ts`
- `src/modules/products/dto/response/product.dto.ts`
- `src/modules/products/mappers/product.mapper.ts`
- `src/modules/products/providers/product.provider.ts`
- `src/modules/products/routes/ROUTES.pso.ts`
- `src/modules/products/services/product.service.ts`
- `tests/products/product.mapper.test.ts`
- `tests/products/product.provider.test.ts`

## Removing the example

Delete `src/modules/products/` and `tests/products/`, then `pso validate`. Nothing else refers to the module: it is discovered from its
directory and registered by its own MODULE.pso.ts.
