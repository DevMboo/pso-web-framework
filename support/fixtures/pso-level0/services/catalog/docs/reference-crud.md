# Reference CRUD: Products

`pso create service catalog` generated a complete, working product API as a removable example of the PSO layered structure.
It is real code: PostgreSQL persistence through Flyway and Spring Data JPA, validation, authorization, RFC 9457 errors and tests.

## Endpoints (served at `/catalog/products`)

| Method | Path | Scope | Answer |
|---|---|---|---|
| POST | `/products` | `products:write` | 201 + Location, 400 validation_failed, 409 conflict |
| GET | `/products?page=0&size=20&sort=createdAt,desc&sku=&name=&active=` | `products:read` | 200 page (max size 100; sort by sku, name, price, createdAt, updatedAt) |
| GET | `/products/{id}` | `products:read` | 200, 404 not_found |
| PUT | `/products/{id}` | `products:write` | 200, 400, 404, 409 |
| DELETE | `/products/{id}` | `products:write` | 204, 404 |

## Files

- `src/main/java/com/pso/catalog/application/dto/request/CreateProductRequest.java`
- `src/main/java/com/pso/catalog/application/dto/request/UpdateProductRequest.java`
- `src/main/java/com/pso/catalog/application/dto/response/ProductResponse.java`
- `src/main/java/com/pso/catalog/application/mapper/ProductMapper.java`
- `src/main/java/com/pso/catalog/application/rest/ProductController.java`
- `src/main/java/com/pso/catalog/application/service/ProductService.java`
- `src/main/java/com/pso/catalog/infrastructure/entity/ProductEntity.java`
- `src/main/java/com/pso/catalog/infrastructure/persistence/ProductRepository.java`
- `src/main/java/com/pso/catalog/infrastructure/persistence/ProductSpecifications.java`
- `src/main/resources/db/migration/V1__create_products.sql`
- `src/test/java/com/pso/catalog/application/mapper/ProductMapperTests.java`
- `src/test/java/com/pso/catalog/application/rest/ProductControllerTests.java`

The shared files (`shared/exception/*`, `shared/validation/PageRequests.java`, `application/dto/response/PageResponse.java`) belong to the
service foundation: keep them, the next resource uses them too.

## Removing the example

1. Delete the files listed above except the shared ones (controller, service, request/response records, mapper, entity, repository,
   specifications, test).
2. The migration `V*__create_products.sql` has already run on every database that started this service. Never delete an applied
   migration: add the next one, `pso make:migration drop-products --service catalog`, with `DROP TABLE products;`. On a fresh
   project that never started against a shared database you may delete the file instead.
3. In the orchestrator, remove `src/modules/products/` (its routes go with it), or keep it and rebind it to another service.
4. `pso validate` and `./mvnw test`.

## Adding another resource the same way

```bash
pso make:crud order --service catalog --fields "code:string:unique:length=3-32:filter:sort,total:decimal:precision=12:scale=2:min=0:sort,paid:boolean:default=false:filter"
```

It writes the same set of files for the new resource, the next Flyway migration, and (with `--orchestrator`) the matching orchestrator module.
