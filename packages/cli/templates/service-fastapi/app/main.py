"""The {{name}} service: a FastAPI application with the PSO capabilities plugged into its lifespan, middleware and dependencies."""

from pathlib import Path

from fastapi import FastAPI

from pso_fastapi import Pso

from app.routers import products  # pso:crud

pso = Pso.from_environment(project_dir=Path(__file__).resolve().parents[1], service="{{name}}")
app = FastAPI(title="{{name}}", lifespan=pso.lifespan, docs_url=None if pso.settings.production else "/docs", redoc_url=None, openapi_url=None if pso.settings.production else "/openapi.json")
pso.install(app)

# every endpoint lives under the service prefix (PSO_SERVICE_PREFIX); the probes /health/* and /metrics stay outside it
app.include_router(products.router, prefix=pso.prefix)  # pso:crud
