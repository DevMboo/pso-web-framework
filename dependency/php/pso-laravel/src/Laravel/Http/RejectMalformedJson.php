<?php

declare(strict_types=1);

namespace Pso\Laravel\Http;

use Closure;
use Illuminate\Http\Request;
use Pso\Laravel\ProblemRendering;
use Symfony\Component\HttpFoundation\Response;

/**
 * A JSON body that is not JSON is a 400 invalid_json problem (Laravel would otherwise read it as an empty input and answer with validation
 * errors). Runs after authentication, so an unauthorized caller never learns anything about the body contract.
 */
final class RejectMalformedJson
{
    public function handle(Request $request, Closure $next): Response
    {
        $raw = $request->getContent();
        if ($raw !== '' && $request->isJson()) {
            json_decode($raw);
            if (json_last_error() !== JSON_ERROR_NONE) {
                return ProblemRendering::response($request, 'invalid_json');
            }
        }
        return $next($request);
    }
}
