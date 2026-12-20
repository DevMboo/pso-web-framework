# pso/laravel

PSO Web Framework development kit for [Laravel](https://laravel.com/). It gives a Laravel service the behaviour of every other PSO runtime
(checked against the PSO contract cases shared by every runtime) while the application keeps Laravel's own structure.

`bootstrap/app.php`:

```php
return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(api: __DIR__.'/../routes/api.php', apiPrefix: Pso::prefix())
    ->withMiddleware(fn (Middleware $m) => Pso::middleware($m))
    ->withExceptions(fn (Exceptions $e) => Pso::exceptions($e))
    ->create();
```

- deny by default: every api route needs a valid bearer token (`pso.auth`); `pso.scopes:products:write` and `pso.roles:admin` narrow
  access; a route opens itself with `->withoutMiddleware('pso.auth')`; access is decided before any FormRequest is validated;
- RFC 9457 problems for every error (validation with field names, malformed JSON, 404, 500 without internal details);
- `/health/live`, `/health/ready`, `/metrics`; correlation id and trace context; redacted JSON logs (`LOG_CHANNEL=pso`);
- rate limiting with PSO's token buckets in a shared cache store; calls to other services by name (`ServiceClient`);
- PSO Dispatch: the transactional outbox (`Outbox::publish()` inside `DB::transaction()`), consumers registered with `Handlers`, and
  `php artisan pso:work` (Redis Streams with predis, RabbitMQ with php-amqplib, Kafka with ext-rdkafka).
- `php artisan pso:outbox-failed` lists the outbox rows the relay gave up on; `php artisan pso:outbox-replay <id>...` (or `--all`) makes
  them pending again once the cause is fixed (`app(Outbox::class)->replayFailed($ids)` in code).

License: Apache-2.0.
