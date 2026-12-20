# pso-fastapi

PSO Web Framework integration for [FastAPI](https://fastapi.tiangolo.com/). It plugs the PSO capabilities of [`pso-sdk`](../pso-sdk) into the
application's own lifespan, middleware and dependencies:

```python
from fastapi import APIRouter, Depends, FastAPI
from pso_fastapi import Pso, require

pso = Pso.from_environment(project_dir=Path(__file__).parents[1])
app = FastAPI(lifespan=pso.lifespan)
pso.install(app)

router = APIRouter(prefix="/products")

@router.get("", dependencies=[Depends(require("products:read"))])
async def list_products(): ...

app.include_router(router, prefix=pso.prefix)
```

- deny by default: a route that declares neither `require(...)`, `principal` nor `public` stops the application at start-up
  (`PSO_ROUTE_UNSECURED`); access is decided before the body is read;
- RFC 9457 problems for every error, including validation (`validation_failed` with field paths) and malformed JSON (`invalid_json`);
- `/health/live`, `/health/ready` (database, broker) and `/metrics`;
- SQLAlchemy 2 (asyncio, asyncpg) from `PSO_DB_*`, the transactional outbox (`Outbox(session, dispatch)`), Alembic migrations;
- PSO Dispatch consumers (`@pso.handler("orders.placed")`) and the outbox relay run inside the ASGI lifespan and stop gracefully.
- `python -m pso_fastapi.outbox failed` lists the outbox rows the relay gave up on; `python -m pso_fastapi.outbox replay --id <id>` (or
  `--all`) makes them pending again once the cause is fixed (`await pso.outbox_store().replay_failed(ids)` in code).

License: Apache-2.0.
