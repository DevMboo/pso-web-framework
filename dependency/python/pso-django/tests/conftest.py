from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path

import django
from django.conf import settings

FIX = Path(__file__).resolve().parents[4] / "support" / "fixtures" / "contracts"
JWT = json.loads((FIX / "jwt" / "cases.json").read_text(encoding="utf-8"))

os.environ.update({"PSO_SERVICE_NAME": "reports", "PSO_SERVICE_PREFIX": "/reports", "PSO_JWT_ISSUER": JWT["issuer"], "PSO_JWT_AUDIENCE": JWT["audience"],
                   "PSO_JWT_JWKS_URI": "https://idp.test/jwks", "PSO_JWT_ALGORITHMS": "ES256", "PSO_RATE_LIMIT_BURST": "1000", "PSO_HTTP_MAX_BODY_BYTES": "4096",
                   "PSO_CORS_ALLOWED_ORIGINS": "https://app.example"})

settings.configure(
    DEBUG=False, SECRET_KEY="test-only", ALLOWED_HOSTS=["testserver"], ROOT_URLCONF="demo.urls", USE_TZ=True, TIME_ZONE="UTC",
    INSTALLED_APPS=["django.contrib.contenttypes", "rest_framework", "pso_django", "demo"],
    MIDDLEWARE=["pso_django.middleware.PsoMiddleware", "django.middleware.common.CommonMiddleware"],
    # a file (not :memory:): the outbox relay runs in its own thread, and every Django connection must see the same database
    DATABASES={"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": os.path.join(tempfile.mkdtemp(prefix="pso-django-tests-"), "db.sqlite3")}},
    REST_FRAMEWORK={"DEFAULT_AUTHENTICATION_CLASSES": ["pso_django.drf.PsoJwtAuthentication"], "DEFAULT_PERMISSION_CLASSES": ["pso_django.drf.Authenticated"],
                    "EXCEPTION_HANDLER": "pso_django.drf.exception_handler", "UNAUTHENTICATED_USER": None},
    PSO_PROJECT_DIR=str(Path(__file__).parent), PSO_CONFIGURE_LOGGING=False, LOGGING_CONFIG=None,
)
django.setup()

from pso.security import JwksCache, JwtVerifier  # noqa: E402
from pso_django import apps as pso_apps  # noqa: E402

svc = pso_apps.service()
svc.verifier = JwtVerifier(svc.settings.jwt, JwksCache(svc.settings.jwt, fetch=lambda: JWT["jwks"]))
