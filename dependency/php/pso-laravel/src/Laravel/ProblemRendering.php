<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Illuminate\Auth\Access\AuthorizationException;
use Illuminate\Auth\AuthenticationException;
use Illuminate\Database\Eloquent\ModelNotFoundException;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Http\Exceptions\PostTooLargeException;
use Illuminate\Http\Exceptions\ThrottleRequestsException;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Validation\ValidationException;
use Pso\Http\Correlation;
use Pso\Json\Canonical;
use Pso\Problems\ProblemCatalog;
use Pso\Problems\ProblemException;
use Pso\Security\AuthenticationFailed;
use Pso\Security\JwtVerifier;
use Symfony\Component\HttpKernel\Exception\HttpExceptionInterface;
use Symfony\Component\HttpKernel\Exception\NotFoundHttpException;

/** Every error of the service leaves it as an RFC 9457 problem in the PSO format; causes are logged (redacted), never shown. */
final class ProblemRendering
{
    /** @param list<array{message: string, field?: string|null}> $errors */
    public static function response(Request $request, string $kind, ?string $detail = null, array $errors = [], array $headers = [], int $statusIfUnknown = 500): JsonResponse
    {
        $body = ProblemCatalog::body($kind, Correlation::current() ?? Correlation::accept(null), '/' . ltrim($request->path(), '/'), $errors, $detail, $statusIfUnknown);
        return new JsonResponse(Canonical::serialize(Canonical::fromPhp($body)), $body['status'], ['Content-Type' => ProblemCatalog::CONTENT_TYPE] + $headers, 0, true);
    }

    public static function register(Exceptions $e): void
    {
        $e->shouldRenderJsonWhen(fn () => true);
        $e->dontReport([ProblemException::class]);
        $e->render(function (\Throwable $ex, Request $request) {
            return match (true) {
                $ex instanceof ProblemException => self::response($request, $ex->kind, $ex->detail, $ex->errors),
                $ex instanceof UpstreamException => self::response($request, $ex->kind, null, [], $ex->circuitOpen ? ['Retry-After' => (string) max(1, (int) $ex->retryAfterSeconds)] : []),
                $ex instanceof ValidationException => self::response($request, 'validation_failed', null, self::fieldErrors($ex)),
                $ex instanceof AuthenticationException, $ex instanceof AuthenticationFailed => self::response($request, 'unauthorized', null, [], ['WWW-Authenticate' => 'Bearer']),
                $ex instanceof AuthorizationException => self::response($request, 'forbidden'),
                $ex instanceof ModelNotFoundException => self::response($request, 'not_found'),
                $ex instanceof NotFoundHttpException => self::notFound($request),
                $ex instanceof PostTooLargeException => self::response($request, 'payload_too_large'),
                $ex instanceof ThrottleRequestsException => self::response($request, 'too_many_requests', null, [], ['Retry-After' => (string) ($ex->getHeaders()['Retry-After'] ?? 1)]),
                $ex instanceof HttpExceptionInterface => self::response($request, ProblemCatalog::kindForStatus($ex->getStatusCode()), null, [], [], $ex->getStatusCode()),
                default => self::response($request, 'internal_error'),
            };
        });
    }

    /** A path no route matches: 401 for an anonymous caller (deny by default, like the Spring filter chain), the 404 otherwise. */
    private static function notFound(Request $request): JsonResponse
    {
        try {
            app(JwtVerifier::class)->verifyHeader($request->header('Authorization'));
        } catch (AuthenticationFailed $f) {
            return self::response($request, 'unauthorized', null, [], ['WWW-Authenticate' => $f->reason === 'missing' ? 'Bearer' : 'Bearer error="invalid_token"']);
        }
        return self::response($request, 'not_found');
    }

    /** @return list<array{message: string, field: string}> field names and messages, never the rejected values */
    private static function fieldErrors(ValidationException $ex): array
    {
        $out = [];
        foreach ($ex->errors() as $field => $messages) {
            foreach ($messages as $m) {
                $out[] = ['field' => (string) $field, 'message' => (string) $m];
            }
        }
        return array_slice($out, 0, 50);
    }
}
