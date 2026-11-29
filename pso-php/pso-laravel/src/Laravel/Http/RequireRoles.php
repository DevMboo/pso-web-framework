<?php

declare(strict_types=1);

namespace Pso\Laravel\Http;

use Closure;
use Illuminate\Http\Request;
use Pso\Laravel\ProblemRendering;
use Symfony\Component\HttpFoundation\Response;

/** pso.roles:admin,auditor — at least one of the listed roles is required (after pso.auth). */
final class RequireRoles
{
    public function handle(Request $request, Closure $next, string ...$roles): Response
    {
        $p = Authenticate::principal($request);
        if ($p === null) {
            return ProblemRendering::response($request, 'unauthorized', null, [], ['WWW-Authenticate' => 'Bearer']);
        }
        if (!$p->allows([], array_values($roles))) {
            return ProblemRendering::response($request, 'forbidden');
        }
        return $next($request);
    }
}
