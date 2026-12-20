"""Alembic environment: the PostgreSQL database of the PSO environment (PSO_DB_*), the models of app.models, PSO's own tables."""

import asyncio

from alembic import context
from sqlalchemy.ext.asyncio import create_async_engine

from pso.settings import load_settings
from pso_fastapi.database import PsoBase, database_url

from app.db import Base
# the models must be imported for autogenerate to see them
from app.models import product  # noqa: F401  # pso:crud

target_metadata = [Base.metadata, PsoBase.metadata]


def run_offline() -> None:
    context.configure(url=database_url(load_settings(default_service="{{name}}")).render_as_string(hide_password=False), target_metadata=target_metadata, literal_binds=True)
    with context.begin_transaction():
        context.run_migrations()


async def run_online() -> None:
    engine = create_async_engine(database_url(load_settings(default_service="{{name}}")))
    async with engine.connect() as conn:
        await conn.run_sync(lambda c: (context.configure(connection=c, target_metadata=target_metadata), context.run_migrations()))
        await conn.commit()
    await engine.dispose()


if context.is_offline_mode():
    run_offline()
else:
    asyncio.run(run_online())
