"""The products API end to end through the real pipeline (security, validation, problems), on SQLite instead of PostgreSQL."""

import os

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

ISSUER, AUDIENCE = "https://idp.test", "pso-api"
os.environ.update({"PSO_SERVICE_NAME": "{{name}}", "PSO_SERVICE_PREFIX": "{{prefix}}", "PSO_JWT_ISSUER": ISSUER, "PSO_JWT_AUDIENCE": AUDIENCE,
                   "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_LOG_FORMAT": "text", "PSO_RATE_LIMIT_BURST": "1000"})

from pso_testing import TestIssuer  # noqa: E402 - the PSO environment above is read when the application is imported

from app.db import Base  # noqa: E402
from app.main import app, pso  # noqa: E402

# PSO Testing: a test identity provider; the service's REAL verifier trusts its key (issuer, audience, algorithms and expiry still checked)
IDP = TestIssuer(issuer=ISSUER, audience=AUDIENCE)


def token(*scopes: str) -> str:
    return IDP.token("tester", scopes=scopes)


@pytest.fixture()
def client() -> TestClient:
    IDP.trust(pso.service)
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
    with TestClient(app) as c:
        app.state.pso_sessions = async_sessionmaker(engine, expire_on_commit=False)
        c.portal.call(_create_schema, engine)  # type: ignore[union-attr]
        yield c


async def _create_schema(engine) -> None:  # type: ignore[no-untyped-def]
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
