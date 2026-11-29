# syntax=docker/dockerfile:1
# {{name}}: Laravel service image on FrankenPHP (Caddy + PHP, the production server; never `artisan serve`). Dependencies are installed
# exactly as locked in composer.lock; the PSO development kit travels with the build context in .pso/vendor/composer.
FROM dunglas/frankenphp:1.14.0-php8.4.28-trixie AS base
# The service listens on an unprivileged port: the binary's file capability (bind below 1024) is removed, so it also runs under
# no-new-privileges (the PSO container hardening), which refuses to exec a binary that carries one.
RUN install-php-extensions pdo_pgsql pcntl sockets rdkafka opcache zip \
 && apt-get update && apt-get install -y --no-install-recommends curl libcap2-bin && rm -rf /var/lib/apt/lists/* \
 && setcap -r /usr/local/bin/frankenphp

FROM base AS build
COPY --from=composer:2.11.3 /usr/bin/composer /usr/bin/composer
WORKDIR /app
COPY composer.json composer.lock ./
COPY .pso/vendor/composer .pso/vendor/composer
RUN composer install --no-dev --no-interaction --no-progress --prefer-dist --no-scripts --no-autoloader
COPY . .
RUN composer dump-autoload --no-dev --optimize --classmap-authoritative && rm -rf .pso tests

FROM base
RUN groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build --chown=10001:10001 /app /app
ENV PSO_ENV=production LOG_CHANNEL=pso APP_ENV=production XDG_CONFIG_HOME=/tmp XDG_DATA_HOME=/tmp
USER 10001
EXPOSE {{port}}
# migrations first (idempotent), then the production server with the PSO TLS configuration.
# The Dispatch worker of this service runs the same image with: php artisan pso:work
CMD ["sh", "-c", "php artisan migrate --force && exec php artisan pso:serve"]
