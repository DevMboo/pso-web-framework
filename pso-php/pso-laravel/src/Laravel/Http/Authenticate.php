<?php

declare(strict_types=1);

namespace Pso\Laravel\Http;

use Closure;
use Illuminate\Http\Request;
use Pso\Laravel\ProblemRendering;
use Pso\Security\AuthenticationFailed;
use Pso\Security\JwtVerifier;
use Pso\Security\Principal;
use Symfony\Component\HttpFoundation\Response;

/** pso.auth: a valid bearer token is required (every api route unless it opens itself with ->withoutMiddleware('pso.auth')). */
final class Authenticate
{
    public const ATTRIBUTE = 'pso.principal';

    public function __construct(private readonly JwtVerifier $verifier)
    {
    }

    public function handle(Request $request, Closure $next): Response
    {
        try {
            $p = $this->verifier->verifyHeader($request->header('Authorization'));
        } catch (AuthenticationFailed $e) {
            return ProblemRendering::response($request, 'unauthorized', null, [], ['WWW-Authenticate' => $e->reason === 'missing' ? 'Bearer' : 'Bearer error="invalid_token"']);
        }
        $request->attributes->set(self::ATTRIBUTE, $p);
        return $next($request);
    }

    /** The authenticated caller of the current request (null on a public route). */
    public static function principal(Request $request): ?Principal
    {
        $p = $request->attributes->get(self::ATTRIBUTE);
        return $p instanceof Principal ? $p : null;
    }
}
