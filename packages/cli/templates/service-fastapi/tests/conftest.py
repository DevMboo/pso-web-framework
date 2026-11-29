"""The products API end to end through the real pipeline (security, validation, problems), on SQLite instead of PostgreSQL."""

import os
import time

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi.testclient import TestClient
from jwt.algorithms import ECAlgorithm
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

ISSUER, AUDIENCE = "https://idp.test", "pso-api"
KEY = ec.generate_private_key(ec.SECP256R1())
os.environ.update({"PSO_SERVICE_NAME": "{{name}}", "PSO_SERVICE_PREFIX": "{{prefix}}", "PSO_JWT_ISSUER": ISSUER, "PSO_JWT_AUDIENCE": AUDIENCE,
                   "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_LOG_FORMAT": "text", "PSO_RATE_LIMIT_BURST": "1000"})

from pso.security import JwksCache, JwtVerifier  # noqa: E402 - the PSO environment above is read when the application is imported

from app.db import Base  # noqa: E402
from app.main import app, pso  # noqa: E402


def token(*scopes: str) -> str:
    return jwt.encode({"iss": ISSUER, "aud": AUDIENCE, "sub": "tester", "exp": int(time.time()) + 300, "scope": " ".join(scopes)}, KEY, algorithm="ES256", headers={"kid": "test-1"})


@pytest.fixture()
def client() -> TestClient:
    jwk = {**ECAlgorithm.to_jwk(KEY.public_key(), as_dict=True), "kid": "test-1", "use": "sig", "alg": "ES256"}
    pso.service.verifier = JwtVerifier(pso.settings.jwt, JwksCache(pso.settings.jwt, fetch=lambda: {"keys": [jwk]}))
    engine = create_async_engine("sqlite+aiosqlite://", poolclass=StaticPool)
    with TestClient(app) as c:
        app.state.pso_sessions = async_sessionmaker(engine, expire_on_commit=False)
        c.portal.call(_create_schema, engine)  # type: ignore[union-attr]
        yield c


async def _create_schema(engine) -> None:  # type: ignore[no-untyped-def]
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
