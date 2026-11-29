<?php

use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Pso\Laravel\Pso;

// PSO hooks into Laravel's own application configuration: the service prefix (PSO_SERVICE_PREFIX), the PSO middleware (correlation,
// limits, deny-by-default authentication, scopes) and RFC 9457 problems for every error.
return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(api: __DIR__ . '/../routes/api.php', commands: __DIR__ . '/../routes/console.php', apiPrefix: Pso::prefix())
    ->withMiddleware(fn (Middleware $m) => Pso::middleware($m))
    ->withExceptions(fn (Exceptions $e) => Pso::exceptions($e))
    ->create();
