<?php

declare(strict_types=1);

namespace Pso\Testing;

use Firebase\JWT\JWT;
use Illuminate\Contracts\Foundation\Application;
use Pso\Security\JwtVerifier;
use Pso\Settings\PsoSettings;

/**
 * A TEST-ONLY identity provider: its own ES256 key pair in memory, tokens for test identities, and `trust()`, which makes the service's
 * REAL JwtVerifier accept its key (issuer, audience, algorithms, expiry and required claims are still checked). It refuses to run in a
 * production process.
 */
final class TestIssuer
{
    public readonly string $kid;
    private \OpenSSLAsymmetricKey $key;

    public function __construct(public readonly string $issuer = 'https://idp.test', public readonly string $audience = 'pso-api')
    {
        $env = strtolower((string) (getenv('PSO_ENV') ?: '') . ' ' . (string) (getenv('APP_ENV') ?: ''));
        if (preg_match('/\bproduction\b/', $env) === 1 || getenv('PSO_TESTING_FORBIDDEN') === '1') {
            throw new \RuntimeException('TestIssuer is a test utility and refuses to run in a production process (PSO_ENV / APP_ENV = production)');
        }
        $this->kid = 'pso-test-' . bin2hex(random_bytes(4));
        $key = openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC]);
        if ($key === false) {
            throw new \RuntimeException('OpenSSL could not create the test key');
        }
        $this->key = $key;
    }

    /** @return array{keys: list<array<string, string>>} */
    public function jwks(): array
    {
        $d = openssl_pkey_get_details($this->key)['ec'];
        $b64 = fn (string $s) => rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
        return ['keys' => [['kty' => 'EC', 'crv' => 'P-256', 'x' => $b64($d['x']), 'y' => $b64($d['y']), 'kid' => $this->kid, 'use' => 'sig', 'alg' => 'ES256']]];
    }

    /** @param list<string> $scopes @param list<string> $roles @param array<string, mixed> $claims */
    public function token(string $sub = 'tester', array $scopes = [], array $roles = [], int $expiresIn = 300, array $claims = []): string
    {
        $now = time();
        $payload = ['iss' => $this->issuer, 'aud' => $this->audience, 'sub' => $sub, 'iat' => $now, 'nbf' => $now - 1, 'exp' => $now + $expiresIn, 'jti' => bin2hex(random_bytes(8))] + $claims;
        if ($scopes) { $payload['scope'] = implode(' ', $scopes); }
        if ($roles) { $payload['roles'] = $roles; }
        return JWT::encode($payload, $this->key, 'ES256', $this->kid);
    }

    /** @param list<string> $scopes @return array{Authorization: string} */
    public function headers(string $sub = 'tester', array $scopes = [], array $roles = []): array
    {
        return ['Authorization' => 'Bearer ' . $this->token($sub, $scopes, $roles)];
    }

    /** The application's real JwtVerifier, with this issuer's key set as its only key source (no network). */
    public function trust(Application $app): void
    {
        $keys = $this->jwks();
        $app->singleton(JwtVerifier::class, fn ($a) => new JwtVerifier($a->make(PsoSettings::class)->jwt, fn () => $keys));
    }
}
