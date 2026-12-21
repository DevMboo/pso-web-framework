---
title: Django configuration
description: The environment variables a Django service reads through the PSO SDK, the Django settings PSO relies on, the service prefix, request limits and environments.
order: 2
keywords: [django, settings.py, environment variables, PSO_SERVICE_NAME, PSO_SERVICE_PREFIX, PSO_ENV, rate limit, body limit, DJANGO_SECRET_KEY, configuration error]
related: [backends/django/overview, backends/django/security, backends/django/database, reference/environment-variables, operations/local/environment-configuration]
---
A Django service has two layers of configuration, and they do not overlap:

- **`config/settings.py`** is ordinary Django configuration, written once by the generator: installed applications, middleware, DRF defaults, URLs. You edit it like any Django settings file.
- **The PSO environment** is read by `pso.settings.load_settings()` when `pso_django` becomes ready. It holds everything that changes between environments or is shared with the other runtimes: the service name and prefix, JWT, database, Dispatch, upstreams, limits and logs. The same variable names are read by the ASP.NET Core, Laravel and FastAPI SDKs, and the infrastructure engine writes them for every environment.

Secrets never come from a file in the project. The SDK reads them from the environment or from mounted files (`PSO_SECRET_FILES`, below).

## Every problem at once

`load_settings()` checks the whole environment and raises one `ConfigurationError` that lists every problem. Django is not ready until it passes, so `runserver`, `migrate`, `pso_worker` and the tests all refuse to start with a wrong value:

```text evidence="expected"
pso.errors.ConfigurationError: invalid PSO configuration:
 - PSO_SERVICE_NAME must be the kebab-case service name
```

This is intentional. A misspelled security setting that is silently ignored is worse than a service that does not start.

## The PSO variables

| Variable | Default | Meaning |
|---|---|---|
| `PSO_SERVICE_NAME` | none (required) | the kebab-case service name: Dispatch source, default consumer group, log field, database name |
| `PSO_SERVICE_PREFIX` | empty (no prefix) | the path the API is served under, for example `/billing`; `/` means none |
| `PSO_ENV` | `development` | `production` refuses unsafe settings (below); the `Dockerfile` sets it |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | where `pso_django.serve` (gunicorn) listens; `pso dev` passes the workspace port to `runserver` |
| `PSO_TLS_CERT_FILE` / `PSO_TLS_KEY_FILE` | none | inbound TLS, both or neither; `PSO_TLS_CLIENT_CA_FILE` and `PSO_TLS_CLIENT_AUTH=require` add mutual TLS |
| `PSO_JWT_ISSUER` / `PSO_JWT_AUDIENCE` / `PSO_JWT_JWKS_URI` | none | all three or none ([security](/backends/django/security)) |
| `PSO_DB_HOST` / `PSO_DB_PORT` / `PSO_DB_NAME` / `PSO_DB_USER` | `localhost` / `5432` / service name with `_` / empty | PostgreSQL ([database](/backends/django/database)) |
| `PSO_DB_PASSWORD` (or `DB_PASSWORD`) / `PSO_DB_SSLMODE` | empty / `prefer` | the password, usually from a secret file |
| `PSO_DISPATCH_*` | Dispatch off | [dispatch](/backends/django/dispatch) |
| `PSO_UPSTREAM_<NAME>` | none | another service by name ([HTTP client](/backends/django/http-client)) |
| `PSO_HTTP_MAX_BODY_BYTES` | `1048576` | the largest request body (below) |
| `PSO_RATE_LIMIT_ENABLED` / `_LIMIT` / `_WINDOW_SECONDS` / `_BURST` | `true` / `600` / `60` / `100` | the per-client token bucket (below) |
| `PSO_RATE_LIMIT_TRUSTED_PROXIES` | none | proxies whose `X-Forwarded-For` is believed |
| `PSO_CORRELATION_HEADER` | `X-Correlation-ID` | the correlation header read and written |
| `PSO_LOG_LEVEL` / `PSO_LOG_FORMAT` | `info` / `json` | `text` for a terminal |
| `PSO_SECRET_FILES` | none | names such as `DB_PASSWORD`: `/run/secrets/<NAME>` is read into the variable `<NAME>` |

The complete list, including the opt-in token checks, service credentials and OpenTelemetry export, is the docstring of `pso/settings.py` in the SDK and the [environment variables](/reference/environment-variables) reference.

## The Django settings PSO adds

The generated `config/settings.py` connects Django to the SDK. These lines are the contract; Django's system checks refuse a service that drops one of the security ones ([security](/backends/django/security#the-system-checks)).

```python title="config/settings.py"
SECRET_KEY = os.environ.get("DJANGO_SECRET_KEY") or secrets.token_urlsafe(50)  # per process when not provided: nothing persists signatures
DEBUG = os.environ.get("PSO_ENV", "development") != "production" and os.environ.get("DJANGO_DEBUG") == "true"
ALLOWED_HOSTS = [h for h in os.environ.get("DJANGO_ALLOWED_HOSTS", "billing,localhost,127.0.0.1").split(",") if h]
...
MIDDLEWARE = [
    "pso_django.middleware.PsoMiddleware",  # first: correlation, limits, problems, access log
    "django.middleware.security.SecurityMiddleware",
    "django.middleware.common.CommonMiddleware",
]
...
DATABASES = {"default": pso_django.database.default(service="billing")}
...
APPEND_SLASH = False
DATA_UPLOAD_MAX_MEMORY_SIZE = int(os.environ.get("PSO_HTTP_MAX_BODY_BYTES", "1048576"))
...
LOGGING_CONFIG = None  # PSO installs the redacted JSON logger (PSO_LOG_FORMAT, PSO_LOG_LEVEL)
```

Why these choices:

- **`SECRET_KEY`** signs nothing a client sends back (the API is stateless, bearer tokens only), so a random key per process is safe. Set `DJANGO_SECRET_KEY` anyway if you add anything that signs data.
- **`DEBUG`** can only be switched on with `DJANGO_DEBUG=true` outside production. With `PSO_ENV=production`, `DEBUG=True` is the system-check error `pso.E005`.
- **`ALLOWED_HOSTS`** comes from `DJANGO_ALLOWED_HOSTS` (comma separated). The default allows the service name, which is the host name inside the container network. `*` in production is the warning `pso.W001`.
- **`APPEND_SLASH = False`** keeps one URL per resource: `/billing/products` and `/billing/products/` are not the same route, and nothing redirects.
- **`LOGGING_CONFIG = None`** leaves logging to PSO: one JSON line per record, secrets redacted, the correlation id attached. Set `PSO_CONFIGURE_LOGGING = False` in a settings module to keep Django's logging (the test settings do).

`PSO_PROJECT_DIR` (default `BASE_DIR`) tells `pso_django` where `dispatch/*.events.json` is.

## The service prefix

`config/urls.py` mounts the probes at the root and the API under the prefix the SDK read from `PSO_SERVICE_PREFIX`:

```python title="config/urls.py"
_prefix = service().settings.prefix.lstrip("/")

urlpatterns = [
    path("", include("pso_django.urls")),
    path(f"{_prefix}/" if _prefix else "", include("products.urls")),
]
```

So `/health/live`, `/health/ready` and `/metrics` never move, and `GET /billing/products` reaches the products view set. The prefix is the one in `pso.workspace.json`; the infrastructure engine and `pso infra:apply` write it into every environment as `PSO_SERVICE_PREFIX`. Without the variable the prefix is empty and the API answers at `/products`, which the orchestrator does not call. Include every new application's `urls.py` in the same prefixed `path(...)`.

## Request limits

`PsoMiddleware` runs first and refuses a request before Django parses it:

| Check | Answer |
|---|---|
| `Content-Length` (or a chunked body) larger than `PSO_HTTP_MAX_BODY_BYTES` | `413` `PSO_HTTP_PAYLOAD_TOO_LARGE` |
| more requests from one client than the token bucket allows | `429` `PSO_RATE_LIMITED`, with `Retry-After` and `RateLimit-Limit` |

The body check happens before authentication, so an anonymous caller cannot make the service read a large body. The rate limit allows `PSO_RATE_LIMIT_LIMIT` requests per `PSO_RATE_LIMIT_WINDOW_SECONDS` with bursts of `PSO_RATE_LIMIT_BURST`, per client address. The buckets are in process memory: each gunicorn worker counts on its own. The probes and `/metrics` are never limited. On shutdown, gunicorn stops accepting connections and lets requests in flight finish within `PSO_SHUTDOWN_GRACE_SECONDS`.

The client address is the peer address. Behind a proxy, list it in `PSO_RATE_LIMIT_TRUSTED_PROXIES` (addresses or CIDR ranges): the rightmost `X-Forwarded-For` address that is not a trusted proxy is used, so a client cannot choose its own identity by sending the header.

### Uploads

The generated DRF configuration accepts JSON only (`DEFAULT_PARSER_CLASSES` is `JSONParser`). A `multipart/form-data` request is answered `415` `PSO_HTTP_UNSUPPORTED_MEDIA_TYPE`. The Python SDK has no file storage module, so file uploads are not part of the PSO integration for Django ([limits](/backends/runtimes#limits-and-what-is-not-supported)). If one view needs them, set `parser_classes` on that view to DRF's `MultiPartParser` and keep `PSO_HTTP_MAX_BODY_BYTES` (also `DATA_UPLOAD_MAX_MEMORY_SIZE`) as the bound.

## Environments

There are two values of `PSO_ENV`, and `production` is the strict one:

| With `PSO_ENV=production` | Refused at start-up |
|---|---|
| no `PSO_JWT_ISSUER`, `PSO_JWT_AUDIENCE`, `PSO_JWT_JWKS_URI` | yes |
| `PSO_UPSTREAM_<NAME>_TLS=false` | yes |
| `PSO_DISPATCH_PROVIDER=memory`, or the memory idempotency store | yes |
| Dispatch without publisher authentication (unless `PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true`) | yes |
| `DEBUG=True` | `pso.E005` |

The values for each environment come from the platform, not from files in the project. In development, `pso dev` reads `services/<name>/.env` and `.env.<environment>` ([environment files](/operations/local/environment-configuration)), and `pso dev:env --service billing` lists where every variable came from, without values. `manage.py` reads no `.env` file: export the variables in the shell when you run a management command by hand.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `ConfigurationError: ... PSO_SERVICE_NAME must be the kebab-case service name` | the process was started outside PSO (a bare `manage.py` command) without the variable; `pso dev`, `pso test` and `pso make:migration` set it, otherwise export it or put it in `services/<name>/.env` |
| `PSO_SERVICE_PREFIX: invalid prefix 'C:/Program Files/Git/billing'` | Git Bash on Windows rewrote `/billing` into a path; run with `MSYS_NO_PATHCONV=1` or set the variable in PowerShell |
| every route answers `404` behind the orchestrator | `PSO_SERVICE_PREFIX` is not set, so the API is at the root |
| `400 Bad Request` from Django for every request | the `Host` header is not in `DJANGO_ALLOWED_HOSTS` |
| `429` during a load test | one client exceeded the bucket; raise `PSO_RATE_LIMIT_*` for that environment or set `PSO_RATE_LIMIT_ENABLED=false` |

## Common mistakes

- Reading `os.environ` in your code for a value the SDK already validated. Use `pso_django.apps.service().settings` instead, so a wrong value fails at start-up.
- Writing a secret into `settings.py` or a committed `.env`.
- Putting a new application's URLs outside the prefixed `path(...)` in `config/urls.py`.
