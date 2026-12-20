<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Illuminate\Contracts\Debug\ExceptionHandler;
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Orchestra\Testbench\TestCase;
use Pso\Json\Canonical;
use Pso\Laravel\Http\Authenticate;
use Pso\Laravel\Http\PsoRequest;
use Pso\Laravel\ProblemRendering;
use Pso\Laravel\PsoServiceProvider;
use Pso\Security\JwtVerifier;
use Pso\Security\TokenChecks;
use Pso\Settings\PsoSettings;
use Pso\Tests\Support\IntrospectionServer;
use Pso\Tests\Unit\ConformanceTest;

/** The revocation list and introspection through the pso.auth middleware: a refused token is the ordinary 401, nothing more. */
final class TokenChecksIntegrationTest extends TestCase
{
    private static IntrospectionServer $server;
    private static string $revocationFile;

    public static function setUpBeforeClass(): void
    {
        self::$server = new IntrospectionServer();
        self::$revocationFile = self::$server->dir . '/revoked.json';
        file_put_contents(self::$revocationFile, '{"jti":[]}');
    }

    public static function tearDownAfterClass(): void
    {
        self::$server->stop();
    }

    private static function token(string $name): string
    {
        foreach (ConformanceTest::fixture('jwt/cases.json')->cases as $c) {
            if ($c->name === $name) {
                return $c->token;
            }
        }
        throw new \LogicException($name);
    }

    protected function getPackageProviders($app): array
    {
        return [PsoServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $jwt = ConformanceTest::fixture('jwt/cases.json');
        $app['config']->set('cache.default', 'array');
        $env = ['PSO_SERVICE_NAME' => 'catalog', 'PSO_SERVICE_PREFIX' => '/catalog', 'PSO_JWT_ISSUER' => $jwt->issuer, 'PSO_JWT_AUDIENCE' => $jwt->audience,
            'PSO_JWT_JWKS_URI' => 'https://idp.test/jwks', 'PSO_JWT_ALGORITHMS' => 'ES256', 'PSO_RATE_LIMIT_BURST' => '1000',
            'PSO_JWT_REVOCATION_FILE' => self::$revocationFile, 'PSO_JWT_REVOCATION_RELOAD_SECONDS' => '1',
            'PSO_JWT_INTROSPECTION_URI' => self::$server->url('introspect'), 'PSO_JWT_INTROSPECTION_CLIENT_ID' => 'catalog', 'PSO_JWT_INTROSPECTION_CLIENT_SECRET' => 'feature-secret',
            'PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS' => '0', 'PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS' => '0', 'PSO_JWT_INTROSPECTION_TIMEOUT_MS' => '500'];
        $app->singleton(PsoSettings::class, fn () => PsoSettings::fromEnvironment($env));
        // the default checks of the verifier: built from the settings above
        $app->singleton(JwtVerifier::class, fn ($app) => new JwtVerifier($app->make(PsoSettings::class)->jwt, fn () => json_decode(Canonical::serialize($jwt->jwks), true)));
    }

    protected function defineRoutes($router): void
    {
        $kernel = app()->make(Kernel::class);
        $kernel->prependMiddleware(PsoRequest::class);
        ProblemRendering::register(new Exceptions(app()->make(ExceptionHandler::class)));
        $router->prefix('catalog')->middleware([Authenticate::class])->group(function () use ($router): void {
            $router->get('me', fn (Request $r) => new JsonResponse(['sub' => Authenticate::principal($r)?->subject]));
        });
    }

    /** @return array{0: int, 1: array<string, mixed>, 2: ?string} */
    private function call401(string $tokenName): array
    {
        $r = $this->getJson('/catalog/me', ['Authorization' => 'Bearer ' . self::token($tokenName)]);
        $body = $r->json();
        unset($body['correlationId'], $body['instance']);
        return [$r->status(), $body, $r->headers->get('WWW-Authenticate')];
    }

    public function testRevokedAndInactiveTokensGetTheOrdinary401(): void
    {
        self::$server->mode('active');
        $this->getJson('/catalog/me', ['Authorization' => 'Bearer ' . self::token('valid token')])->assertOk()->assertExactJson(['sub' => 'user-1']);
        $request = self::$server->requests()[0];
        $this->assertSame('POST', $request['method']);
        $this->assertSame('Basic ' . base64_encode('catalog:feature-secret'), $request['authorization']);

        $expired = $this->call401('expired');
        $this->assertSame(401, $expired[0]);
        $this->assertSame('PSO_AUTH_UNAUTHORIZED', $expired[1]['code']);
        $this->assertSame('Bearer error="invalid_token"', $expired[2]);

        foreach (['inactive', 'error', 'slow'] as $mode) {
            self::$server->mode($mode);
            $this->assertSame($expired, $this->call401('valid token'), "{$mode}: the same 401 as an expired token (no new problem code, no reason)");
        }

        self::$server->mode('active');
        file_put_contents(self::$revocationFile, '{"subjects":[{"sub":"user-1","issuedBefore":"2030-01-01T00:00:00Z"}]}'); // the token has no iat
        usleep(1_100_000); // PSO_JWT_REVOCATION_RELOAD_SECONDS=1
        self::$server->clear();
        $this->assertSame($expired, $this->call401('valid token'), 'revoked: the same 401');
        $this->assertSame([], self::$server->requests(), 'a revoked token is refused before introspection');
        $r = $this->getJson('/catalog/me', ['Authorization' => 'Bearer ' . self::token('valid token')]);
        $this->assertStringNotContainsString('revoked', (string) $r->getContent());

        // what the service provider wires: one instance per configuration and process (a long-running worker keeps its cache and list)
        $jwt = $this->app->make(PsoSettings::class)->jwt;
        $this->assertInstanceOf(TokenChecks::class, TokenChecks::shared($jwt, $this->app->make('log')));
        $this->assertSame(TokenChecks::shared($jwt), TokenChecks::shared($jwt));
    }
}
