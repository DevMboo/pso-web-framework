"""Django settings of the {{name}} service. PSO configures security, problems, the database and observability from the PSO environment."""

import os
import secrets
from pathlib import Path

import pso_django.database

BASE_DIR = Path(__file__).resolve().parent.parent
PSO_PROJECT_DIR = BASE_DIR

# the key signs nothing a client can send back (the API is stateless, bearer tokens only); it still must not be guessable in production
SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY") or secrets.token_urlsafe(50)  # per process when not provided: nothing persists signatures
DEBUG = os.environ.get("PSO_ENV", "development") != "production" and os.environ.get("DJANGO_DEBUG") == "true"
ALLOWED_HOSTS = [h for h in os.environ.get("DJANGO_ALLOWED_HOSTS", "{{name}},localhost,127.0.0.1").split(",") if h]

INSTALLED_APPS = [
    "django.contrib.contenttypes",
    "rest_framework",
    "pso_django",
    "products",  # pso:crud
]

MIDDLEWARE = [
    "pso_django.middleware.PsoMiddleware",  # first: correlation, limits, problems, access log
    "django.middleware.security.SecurityMiddleware",
    "django.middleware.common.CommonMiddleware",
]

ROOT_URLCONF = "config.urls"
WSGI_APPLICATION = "config.wsgi.application"
DATABASES = {"default": pso_django.database.default(service="{{name}}")}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
USE_TZ = True
TIME_ZONE = "UTC"
APPEND_SLASH = False
DATA_UPLOAD_MAX_MEMORY_SIZE = int(os.environ.get("PSO_HTTP_MAX_BODY_BYTES", "1048576"))

REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": ["pso_django.drf.PsoJwtAuthentication"],
    "DEFAULT_PERMISSION_CLASSES": ["pso_django.drf.Authenticated"],  # deny by default
    "EXCEPTION_HANDLER": "pso_django.drf.exception_handler",
    "DEFAULT_RENDERER_CLASSES": ["rest_framework.renderers.JSONRenderer"],
    "DEFAULT_PARSER_CLASSES": ["rest_framework.parsers.JSONParser"],
    "UNAUTHENTICATED_USER": None,
    "COERCE_DECIMAL_TO_STRING": True,
}

LOGGING_CONFIG = None  # PSO installs the redacted JSON logger (PSO_LOG_FORMAT, PSO_LOG_LEVEL)
