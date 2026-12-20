<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Middleware\HandleCors;
use Illuminate\Routing\Middleware\SubstituteBindings;
use Pso\Laravel\Http\Authenticate;
use Pso\Laravel\Http\PsoCors;
use Pso\Laravel\Http\PsoRequest;
use Pso\Laravel\Http\RejectMalformedJson;
use Pso\Laravel\Http\RequireRoles;
use Pso\Laravel\Http\RequireScopes;
use Pso\Settings\PsoSettings;

/**
 * The PSO hooks of bootstrap/app.php, so a Laravel service keeps Laravel's own application configuration:
 *
 *     ->withRouting(api: __DIR__.'/../routes/api.php', apiPrefix: Pso::prefix(), health: null)
 *     ->withMiddleware(fn (Middleware $m) => Pso::middleware($m))
 *     ->withExceptions(fn (Exceptions $e) => Pso::exceptions($e))
 *
 * Security is deny-by-default: every route of the api group needs a valid bearer token (pso.auth); a route opens itself explicitly with
 * ->withoutMiddleware('pso.auth'); pso.scopes:a,b and pso.roles:r1,r2 narrow access. Authentication and authorization run before the
 * controller, so before any FormRequest is validated.
 */
final class Pso
{
    /** The endpoint prefix the service applies itself (PSO_SERVICE_PREFIX, without the leading slash, as Laravel's apiPrefix expects). */
    public static function prefix(): string
    {
        $raw = (string) (getenv('PSO_SERVICE_PREFIX') ?: '');
        $problems = [];
        return ltrim(PsoSettings::normalizePrefix($raw, $problems), '/');
    }

    public static function middleware(Middleware $m): void
    {
        // Laravel's HandleCors allows every origin on api/* by default: the PSO policy (PSO_CORS_ALLOWED_ORIGINS) replaces it
        $m->remove(HandleCors::class);
        $m->prepend(PsoCors::class);
        $m->prepend(PsoRequest::class);
        $m->alias(['pso.auth' => Authenticate::class, 'pso.scopes' => RequireScopes::class, 'pso.roles' => RequireRoles::class]);
        $m->api(prepend: [Authenticate::class, RejectMalformedJson::class]);
        // access is decided before anything reads the body or binds models: inserted into Laravel's own priority list, which is kept
        foreach ([Authenticate::class, RequireScopes::class, RequireRoles::class, RejectMalformedJson::class] as $class) {
            $m->prependToPriorityList(SubstituteBindings::class, $class);
        }
        $m->trustProxies(at: []); // the client address comes from PSO's own trusted-proxy rule (PSO_RATE_LIMIT_TRUSTED_PROXIES)
    }

    public static function exceptions(Exceptions $e): void
    {
        ProblemRendering::register($e);
    }
}
