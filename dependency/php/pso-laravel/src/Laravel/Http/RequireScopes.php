<?php

declare(strict_types=1);

namespace Pso\Laravel\Http;

use Closure;
use Illuminate\Http\Request;
use Pso\Laravel\ProblemRendering;
use Symfony\Component\HttpFoundation\Response;

/** pso.scopes:products:write,products:read — every listed scope is required (after pso.auth). */
final class RequireScopes
{
    public function handle(Request $request, Closure $next, string ...$scopes): Response
    {
        $p = Authenticate::principal($request);
        if ($p === null) {
            return ProblemRendering::response($request, 'unauthorized', null, [], ['WWW-Authenticate' => 'Bearer']);
        }
        if (!$p->allows(array_values($scopes))) {
            return ProblemRendering::response($request, 'forbidden');
        }
        return $next($request);
    }
}
