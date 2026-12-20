<?php

declare(strict_types=1);

namespace Pso\Http;

/**
 * The PSO cross-origin policy (PSO_CORS_ALLOWED_ORIGINS), the same in every runtime: no origin is allowed unless listed; a listed
 * origin is echoed back (never "*"), with the methods GET, POST, PUT, PATCH, DELETE and the headers Authorization, Content-Type
 * and the correlation header; credentials (cookies) are never allowed. A preflight is answered here, before authentication, so a
 * browser can ask; a refused one gets no CORS headers and the browser blocks the real request.
 */
final class Cors
{
    public const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

    /** @var list<string> */
    private readonly array $headers;

    /** @param list<string> $origins */
    public function __construct(private readonly array $origins, string $correlationHeader = 'X-Correlation-ID')
    {
        $this->headers = array_values(array_unique(['Authorization', 'Content-Type', $correlationHeader]));
    }

    public function enabled(): bool
    {
        return $this->origins !== [];
    }

    public static function isPreflight(string $method, ?string $origin, ?string $requestMethod): bool
    {
        return strtoupper($method) === 'OPTIONS' && $origin !== null && $origin !== '' && $requestMethod !== null && $requestMethod !== '';
    }

    public function allows(?string $origin): bool
    {
        return $origin !== null && in_array($origin, $this->origins, true);
    }

    /**
     * Headers for the answer to a preflight (204): empty when the origin, the method or a requested header is not allowed.
     *
     * @return array<string, string>
     */
    public function preflight(?string $origin, string $requestMethod, ?string $requestHeaders): array
    {
        if (!$this->allows($origin) || !in_array(strtoupper($requestMethod), self::METHODS, true)) {
            return [];
        }
        $allowed = array_map('strtolower', $this->headers);
        foreach (array_filter(array_map('trim', explode(',', (string) $requestHeaders))) as $h) {
            if (!in_array(strtolower($h), $allowed, true)) {
                return [];
            }
        }
        return [
            'Access-Control-Allow-Origin' => (string) $origin,
            'Access-Control-Allow-Methods' => implode(', ', self::METHODS),
            'Access-Control-Allow-Headers' => implode(', ', $this->headers),
            'Vary' => 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
        ];
    }

    /**
     * Headers for an actual cross-origin response: the origin is echoed only when it is listed.
     *
     * @return array<string, string>
     */
    public function actual(?string $origin): array
    {
        return $this->allows($origin) ? ['Access-Control-Allow-Origin' => (string) $origin, 'Vary' => 'Origin'] : [];
    }
}
