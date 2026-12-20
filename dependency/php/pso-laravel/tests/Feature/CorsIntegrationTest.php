<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Illuminate\Contracts\Http\Kernel;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Middleware\HandleCors;
use Orchestra\Testbench\TestCase;
use Pso\Laravel\Http\Authenticate;
use Pso\Laravel\Http\PsoCors;
use Pso\Laravel\Http\PsoRequest;
use Pso\Laravel\Pso;
use Pso\Laravel\PsoServiceProvider;
use Pso\Settings\PsoSettings;

/** PSO_CORS_ALLOWED_ORIGINS is applied, and Laravel's HandleCors (every origin on api/* by default) is not in a PSO service. */
final class CorsIntegrationTest extends TestCase
{
    /** @var array<string, string> */
    private static array $env = [];

    protected function getPackageProviders($app): array
    {
        return [PsoServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $app['config']->set('cache.default', 'array');
        $env = ['PSO_SERVICE_NAME' => 'catalog', 'PSO_SERVICE_PREFIX' => '/catalog', 'PSO_JWT_ISSUER' => 'https://idp.test', 'PSO_JWT_AUDIENCE' => 'catalog',
            'PSO_JWT_JWKS_URI' => 'https://idp.test/jwks', 'PSO_JWT_ALGORITHMS' => 'ES256', 'PSO_RATE_LIMIT_BURST' => '1000'] + self::$env;
        $app->singleton(PsoSettings::class, fn () => PsoSettings::fromEnvironment($env));
    }

    protected function defineRoutes($router): void
    {
        // the global stack bootstrap/app.php builds with Pso::middleware()
        $m = new Middleware();
        Pso::middleware($m);
        $kernel = app()->make(Kernel::class);
        $kernel->setGlobalMiddleware($m->getGlobalMiddleware());
        $router->prefix('catalog')->middleware([Authenticate::class])->group(function () use ($router): void {
            $router->get('status', fn () => new JsonResponse(['ok' => true]))->withoutMiddleware(Authenticate::class);
            $router->get('products', fn () => new JsonResponse([]));
        });
    }

    protected function tearDown(): void
    {
        self::$env = [];
        parent::tearDown();
    }

    public function testPsoReplacesHandleCorsRightAfterItsRequestPipeline(): void
    {
        $m = new Middleware();
        Pso::middleware($m);
        $global = $m->getGlobalMiddleware();
        $this->assertNotContains(HandleCors::class, $global);
        $this->assertSame([PsoRequest::class, PsoCors::class], array_slice($global, 0, 2));
    }

    public function testWithoutAListNoOriginIsAllowed(): void
    {
        $r = $this->call('OPTIONS', '/catalog/products', [], [], [], ['HTTP_ORIGIN' => 'https://evil.example', 'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'GET']);
        $this->assertSame(204, $r->status());
        $this->assertFalse($r->headers->has('Access-Control-Allow-Origin'), 'Laravel\'s default would answer "*"');
        $r = $this->get('/catalog/status', ['Origin' => 'https://evil.example']);
        $r->assertOk();
        $this->assertFalse($r->headers->has('Access-Control-Allow-Origin'));
    }

    public function testAListedOriginIsAllowedAndAnotherIsNot(): void
    {
        self::$env = ['PSO_CORS_ALLOWED_ORIGINS' => 'https://app.example, https://admin.example'];
        $this->refreshApplication();
        $pre = ['HTTP_ORIGIN' => 'https://app.example', 'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'GET', 'HTTP_ACCESS_CONTROL_REQUEST_HEADERS' => 'authorization'];
        // the preflight carries no token: it is answered before authentication
        $r = $this->call('OPTIONS', '/catalog/products', [], [], [], $pre);
        $this->assertSame(204, $r->status());
        $this->assertSame('https://app.example', $r->headers->get('Access-Control-Allow-Origin'));
        $this->assertSame('GET, POST, PUT, PATCH, DELETE', $r->headers->get('Access-Control-Allow-Methods'));
        $this->assertFalse($r->headers->has('Access-Control-Allow-Credentials'));
        $this->assertSame('nosniff', $r->headers->get('X-Content-Type-Options'), 'the PSO pipeline still runs');
        $r = $this->call('OPTIONS', '/catalog/products', [], [], [], ['HTTP_ORIGIN' => 'https://evil.example'] + $pre);
        $this->assertFalse($r->headers->has('Access-Control-Allow-Origin'));
        $r = $this->get('/catalog/status', ['Origin' => 'https://app.example']);
        $r->assertOk()->assertHeader('Access-Control-Allow-Origin', 'https://app.example')->assertHeader('Vary', 'Origin');
        $this->assertFalse($this->get('/catalog/status', ['Origin' => 'https://evil.example'])->headers->has('Access-Control-Allow-Origin'));
        // an error answer for a listed origin carries the header too, so the browser can read the problem
        $r = $this->get('/catalog/products', ['Origin' => 'https://app.example']);
        $r->assertStatus(401)->assertHeader('Access-Control-Allow-Origin', 'https://app.example');
    }
}
