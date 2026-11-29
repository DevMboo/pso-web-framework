"""Tests run the real pipeline on SQLite (no PostgreSQL needed); everything else is the production configuration."""

import os

# the PSO environment of the tests (a test identity provider; the tests sign their own tokens): set before the settings are read
for k, v in {"PSO_SERVICE_NAME": "{{name}}", "PSO_SERVICE_PREFIX": "{{prefix}}", "PSO_JWT_ISSUER": "https://idp.test", "PSO_JWT_AUDIENCE": "pso-api",
             "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_RATE_LIMIT_BURST": "1000"}.items():
    os.environ.setdefault(k, v)

from config.settings import *  # noqa: E402,F403

SECRET_KEY = "test-only"
DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}
PSO_CONFIGURE_LOGGING = False
