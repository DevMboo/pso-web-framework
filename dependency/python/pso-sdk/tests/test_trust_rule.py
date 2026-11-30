"""Production refuses an unauthenticated Dispatch, as the Node and Spring runtimes do."""
from __future__ import annotations

from pso.errors import ConfigurationError
from pso.settings import load_settings

RULE = "production requires publisher authentication"


def problems(**extra: str) -> str:
    env = {"PSO_SERVICE_NAME": "reports", "PSO_ENV": "production", "PSO_DISPATCH_ENABLED": "true", "PSO_DISPATCH_PROVIDER": "redis", "PSO_DISPATCH_REDIS_URL": "redis://redis:6379"} | extra
    try:
        load_settings(env)
        return ""
    except ConfigurationError as e:
        return str(e)


def test_mode_off_is_refused_in_production_unless_declared() -> None:
    assert RULE in problems()
    assert RULE not in problems(PSO_DISPATCH_ALLOW_UNAUTHENTICATED="true")
    assert RULE not in problems(PSO_DISPATCH_TRUST_MODE="required", PSO_DISPATCH_SIGNING_KEY="k" * 40)
    assert RULE not in problems(PSO_ENV="development")
