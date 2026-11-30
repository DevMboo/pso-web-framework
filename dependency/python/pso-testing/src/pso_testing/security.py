"""A TEST-ONLY identity provider: its own ES256 key pair in memory, tokens for test identities, and the hook that makes a PSO service
trust it with its REAL verifier (issuer, audience, algorithms, expiry, required claims). It refuses to run in a production process."""

from __future__ import annotations

import os
import time
import uuid
from collections.abc import Iterable
from typing import Any

import jwt
from cryptography.hazmat.primitives.asymmetric import ec
from jwt.algorithms import ECAlgorithm


class TestSecurityError(RuntimeError):
    pass


def assert_test_environment(what: str) -> None:
    env = f"{os.environ.get('PSO_ENV', '')} {os.environ.get('NODE_ENV', '')} {os.environ.get('DJANGO_ENV', '')}".lower()
    if "production" in env.split() or os.environ.get("PSO_TESTING_FORBIDDEN") == "1":
        raise TestSecurityError(f"{what} is a test utility and refuses to run in a production process (PSO_ENV=production)")


class TestIssuer:
    """Tokens of test identities, signed by a key that exists only in this process."""

    __test__ = False  # not a pytest test class

    def __init__(self, issuer: str | None = None, audience: str | None = None) -> None:
        assert_test_environment("TestIssuer")
        self.issuer = issuer or os.environ.get("PSO_JWT_ISSUER") or "https://pso-test-issuer.invalid"
        self.audience = audience or (os.environ.get("PSO_JWT_AUDIENCE") or "pso-api").split(",")[0]
        self.kid = f"pso-test-{uuid.uuid4().hex[:8]}"
        self._key = ec.generate_private_key(ec.SECP256R1())

    @property
    def jwks(self) -> dict[str, Any]:
        return {"keys": [{**ECAlgorithm.to_jwk(self._key.public_key(), as_dict=True), "kid": self.kid, "use": "sig", "alg": "ES256"}]}

    def token(self, sub: str = "tester", *, scopes: Iterable[str] = (), roles: Iterable[str] = (), expires_in: int = 300, **claims: Any) -> str:
        now = int(time.time())
        payload: dict[str, Any] = {"iss": self.issuer, "aud": self.audience, "sub": sub, "iat": now, "nbf": now - 1, "exp": now + expires_in, "jti": uuid.uuid4().hex, **claims}
        if scopes:
            payload["scope"] = " ".join(scopes)
        if roles:
            payload["roles"] = list(roles)
        return jwt.encode(payload, self._key, algorithm="ES256", headers={"kid": self.kid})

    def bearer(self, sub: str = "tester", **kw: Any) -> str:
        return f"Bearer {self.token(sub, **kw)}"

    def headers(self, sub: str = "tester", **kw: Any) -> dict[str, str]:
        """``Authorization`` for FastAPI/httpx clients."""
        return {"Authorization": self.bearer(sub, **kw)}

    def django_headers(self, sub: str = "tester", **kw: Any) -> dict[str, str]:
        """``HTTP_AUTHORIZATION`` for the Django test client."""
        return {"HTTP_AUTHORIZATION": self.bearer(sub, **kw)}

    def trust(self, service: Any) -> None:
        """The service's real verifier, with this issuer's key set as its only key source (no network)."""
        from pso.security import JwksCache, JwtVerifier  # noqa: PLC0415 - Django services import the SDK only after settings are configured

        keys = self.jwks
        service.verifier = JwtVerifier(service.settings.jwt, JwksCache(service.settings.jwt, fetch=lambda: keys))
