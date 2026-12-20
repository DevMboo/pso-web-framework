# syntax=docker/dockerfile:1
# {{name}}: Django service image. Dependencies are installed exactly as locked in uv.lock (the build fails if the lock is stale); the PSO
# development kit travels with the build context in .pso/vendor/python (pso docker:build copies it there).
FROM ghcr.io/astral-sh/uv:0.13.10 AS uv

FROM python:3.13.18-slim-trixie AS build
COPY --from=uv /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT=/app/.venv
WORKDIR /app
COPY pyproject.toml uv.lock ./
COPY .pso/vendor/python .pso/vendor/python
RUN uv sync --locked --no-dev --no-install-project
COPY manage.py ./
COPY config config
COPY products products # pso:crud
COPY dispatch dispatch

FROM python:3.13.18-slim-trixie
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build /app /app
ENV PATH="/app/.venv/bin:$PATH" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 DJANGO_SETTINGS_MODULE=config.settings PSO_ENV=production
USER 10001
EXPOSE {{port}}
# migrations first (idempotent), then the production server (gunicorn, never runserver; TLS from the PSO environment).
# The Dispatch worker of this service runs the same image with: python manage.py pso_worker
CMD ["sh", "-c", "python manage.py migrate --noinput && exec python -m pso_django.serve config.wsgi:application"]
