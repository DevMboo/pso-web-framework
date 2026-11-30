# PHP toolchain of PSO (tests of the PHP development kit; Composer for Laravel services when it is not installed on the machine;
# pcov: the coverage driver of `pso test --coverage`).
FROM php:8.4.28-cli-trixie
COPY --from=composer:2.11.3 /usr/bin/composer /usr/bin/composer
RUN apt-get update && apt-get install -y --no-install-recommends libpq-dev librdkafka-dev libzip-dev unzip git \
 && docker-php-ext-install pdo_pgsql pcntl sockets zip bcmath \
 && pecl install rdkafka-6.0.5 pcov-1.0.12 && docker-php-ext-enable rdkafka pcov \
 && rm -rf /var/lib/apt/lists/* /tmp/pear
ENV COMPOSER_HOME=/composer COMPOSER_ALLOW_SUPERUSER=1
WORKDIR /app
