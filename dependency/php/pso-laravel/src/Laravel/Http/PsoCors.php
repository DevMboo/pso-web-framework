<?php

declare(strict_types=1);

namespace Pso\Laravel\Http;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Http\Response as LaravelResponse;
use Pso\Http\Cors;
use Pso\Settings\PsoSettings;
use Symfony\Component\HttpFoundation\Response;

/**
 * PSO_CORS_ALLOWED_ORIGINS applied (global middleware, right after PsoRequest, before authentication). It replaces Laravel's own
 * HandleCors, whose default configuration allows every origin on api/*: a PSO service allows only the origins it lists.
 */
final class PsoCors
{
    private readonly Cors $cors;

    public function __construct(PsoSettings $settings)
    {
        $this->cors = new Cors($settings->corsOrigins, $settings->correlationHeader);
    }

    public function handle(Request $request, Closure $next): Response
    {
        $origin = $request->headers->get('Origin');
        if (Cors::isPreflight($request->getMethod(), $origin, $request->headers->get('Access-Control-Request-Method'))) {
            // answered here, never routed: a preflight carries no token, and an unlisted origin gets no CORS headers
            return new LaravelResponse('', 204, $this->cors->preflight($origin, (string) $request->headers->get('Access-Control-Request-Method'), $request->headers->get('Access-Control-Request-Headers')));
        }
        $response = $next($request);
        foreach ($this->cors->actual($origin) as $k => $v) {
            $response->headers->set($k, $v);
        }
        return $response;
    }
}
