<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Illuminate\Contracts\Debug\ExceptionHandler;
use Illuminate\Contracts\Http\Kernel;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Http\FormRequest;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;
use Orchestra\Testbench\TestCase;
use Pso\Dispatch\Adapter;
use Pso\Dispatch\ConsumeContext;
use Pso\Dispatch\Envelope;
use Pso\Dispatch\MemoryAdapter;
use Pso\Json\Canonical;
use Pso\Laravel\Handlers;
use Pso\Laravel\Http\Authenticate;
use Pso\Laravel\Http\PsoRequest;
use Pso\Laravel\Http\RejectMalformedJson;
use Pso\Laravel\Http\RequireRoles;
use Pso\Laravel\Http\RequireScopes;
use Pso\Laravel\Outbox;
use Pso\Laravel\OutboxMessage;
use Pso\Laravel\ProblemRendering;
use Pso\Laravel\PsoServiceProvider;
use Pso\Problems\ProblemException;
use Pso\Security\JwtVerifier;
use Pso\Settings\PsoSettings;
use Pso\Tests\Unit\ConformanceTest;

final class StoreProduct extends FormRequest
{
    public function rules(): array
    {
        return ['name' => ['required', 'string', 'min:1', 'max:80'], 'price' => ['required', 'regex:/^\d+\.\d{2}$/D']];
    }
}

final class RecordCreated
{
    /** @var list<string> */
    public static array $seen = [];

    public function handle(object $payload, ConsumeContext $ctx): void
    {
        self::$seen[] = $payload->productId . '@' . $ctx->envelope->correlationId;
    }
}

final class LaravelIntegrationTest extends TestCase
{
    private static function env(): array
    {
        $jwt = ConformanceTest::fixture('jwt/cases.json');
        return ['PSO_SERVICE_NAME' => 'catalog', 'PSO_SERVICE_PREFIX' => '/catalog', 'PSO_JWT_ISSUER' => $jwt->issuer, 'PSO_JWT_AUDIENCE' => $jwt->audience,
            'PSO_JWT_JWKS_URI' => 'https://idp.test/jwks', 'PSO_JWT_ALGORITHMS' => 'ES256', 'PSO_RATE_LIMIT_BURST' => '1000', 'PSO_HTTP_MAX_BODY_BYTES' => '4096',
            'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'memory', 'PSO_DISPATCH_OUTBOX_ENABLED' => 'true', 'PSO_LOG_FORMAT' => 'json'];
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
        $app['config']->set('database.default', 'testing');
        $app['config']->set('cache.default', 'array');
        $app->singleton(PsoSettings::class, fn () => PsoSettings::fromEnvironment(self::env()));
        $jwt = ConformanceTest::fixture('jwt/cases.json');
        $app->singleton(JwtVerifier::class, fn ($app) => new JwtVerifier($app->make(PsoSettings::class)->jwt, fn () => json_decode(Canonical::serialize($jwt->jwks), true)));
        $app->singleton(Adapter::class, fn () => new MemoryAdapter());
        file_put_contents($app->basePath('dispatch.json.tmp'), '');
        @mkdir($app->basePath('dispatch'));
        file_put_contents($app->basePath('dispatch/channels.events.json'), '{"events":[{"name":"channels.publish","version":1,"channel":"channels-events","key":"channel","schema":{"type":"object","required":["v","id","type","channel","ts","source","payload"]}}]}');
        file_put_contents($app->basePath('dispatch/catalog.events.json'), '{"events":[{"name":"catalog.product-created","version":1,"channel":"catalog","key":"productId","schema":{"type":"object","required":["productId","name","price"],"additionalProperties":false,"properties":{"productId":{"type":"string"},"name":{"type":"string","minLength":1},"price":{"type":"string","pattern":"^\\\\d+\\\\.\\\\d{2}$"}}}}]}');
    }

    protected function defineDatabaseMigrations(): void
    {
        $this->loadMigrationsFrom(dirname(__DIR__, 2) . '/database/migrations');
    }

    protected function defineRoutes($router): void
    {
        $kernel = app()->make(Kernel::class); // $this->app is assigned only after the routes are defined
        $kernel->prependMiddleware(PsoRequest::class);
        $router->aliasMiddleware('pso.auth', Authenticate::class);
        $router->aliasMiddleware('pso.scopes', RequireScopes::class);
        $router->aliasMiddleware('pso.roles', RequireRoles::class);
        foreach ([PsoRequest::class, Authenticate::class, RequireScopes::class, RequireRoles::class, RejectMalformedJson::class] as $class) {
            $kernel->appendToMiddlewarePriority($class); // what Pso::middleware() does in bootstrap/app.php
        }
        ProblemRendering::register(new Exceptions(app()->make(ExceptionHandler::class)));
        $router->prefix('catalog')->middleware([Authenticate::class, RejectMalformedJson::class])->group(function () use ($router): void {
            $router->get('products', fn (Request $r) => new JsonResponse([['name' => 'a', 'by' => Authenticate::principal($r)?->subject]]))->middleware('pso.scopes:customers:read');
            $router->post('products', function (StoreProduct $req, Outbox $outbox) {
                $id = 'p-' . bin2hex(random_bytes(4));
                DB::transaction(function () use ($outbox, $id, $req): void {
                    $outbox->publish('catalog.product-created', ['productId' => $id, 'name' => $req->validated('name'), 'price' => $req->validated('price')]);
                    $outbox->publishChannel('products', 'catalog.product-created', ['productId' => $id]); // durable, with the same transaction
                });
                return new JsonResponse(['id' => $id], 201);
            })->middleware(['pso.scopes:customers:read', 'pso.roles:admin']);
            $router->delete('products/{id}', fn () => response()->noContent())->middleware('pso.scopes:products:write');
            $router->get('products/{id}', fn (string $id) => throw ProblemException::notFound("product {$id} does not exist"));
            $router->get('status', fn () => new JsonResponse(['ok' => true]))->withoutMiddleware(Authenticate::class);
            $router->get('crash', fn () => throw new \RuntimeException('password=hunter2'))->withoutMiddleware(Authenticate::class);
        });
    }

    private function auth(string $token = 'valid token'): array
    {
        return ['Authorization' => 'Bearer ' . self::token($token)];
    }

    public function testSecurityProblemsAndPipeline(): void
    {
        $this->getJson('/health/live')->assertOk()->assertExactJson(['status' => 'UP']);
        $r = $this->getJson('/catalog/products');
        $r->assertStatus(401)->assertHeader('Content-Type', 'application/problem+json')->assertHeader('WWW-Authenticate', 'Bearer');
        $this->assertSame('PSO_AUTH_UNAUTHORIZED', $r->json('code'));
        foreach (['expired', 'wrong issuer', 'issuer differs by a trailing slash', 'missing subject', 'signed by another key', 'alg none', 'HS256 token', 'key id the JWKS does not publish'] as $bad) {
            $this->assertSame(401, $this->getJson('/catalog/products', $this->auth($bad))->status(), "accepted: {$bad}");
        }
        $r = $this->getJson('/catalog/products', $this->auth() + ['X-Correlation-ID' => 'abcd-1234-xyz']);
        $r->assertOk()->assertHeader('X-Correlation-ID', 'abcd-1234-xyz')->assertHeader('X-Content-Type-Options', 'nosniff');
        $this->assertSame('user-1', $r->json('0.by'));
        // authorization before the body
        $this->assertSame(403, $this->call('DELETE', '/catalog/products/1', [], [], [], ['HTTP_AUTHORIZATION' => 'Bearer ' . self::token('valid token'), 'CONTENT_TYPE' => 'application/json'], '{bad')->status());
        $r = $this->call('POST', '/catalog/products', [], [], [], ['HTTP_AUTHORIZATION' => 'Bearer ' . self::token('valid token'), 'CONTENT_TYPE' => 'application/json', 'HTTP_ACCEPT' => 'application/json'], '{bad');
        $this->assertSame(400, $r->status());
        $this->assertSame('PSO_HTTP_INVALID_JSON', $r->json('code'));
        $r = $this->postJson('/catalog/products', ['name' => '', 'price' => '1'], $this->auth());
        $r->assertStatus(400);
        $this->assertSame('PSO_VALIDATION_FAILED', $r->json('code'));
        $this->assertSame(['name', 'price'], array_values(array_unique(array_column($r->json('errors'), 'field'))));
        $r = $this->getJson('/catalog/products/p9', $this->auth());
        $r->assertStatus(404);
        $this->assertSame(['type', 'title', 'status', 'detail', 'instance', 'code', 'correlationId', 'error'], array_keys($r->json()));
        $this->assertSame('/catalog/products/p9', $r->json('instance'));
        $this->getJson('/catalog/status')->assertOk()->assertExactJson(['ok' => true]);
        $r = $this->getJson('/catalog/crash');
        $r->assertStatus(500);
        $this->assertStringNotContainsString('hunter2', $r->getContent());
        $this->assertSame('PSO_INTERNAL_ERROR', $r->json('code'));
        $this->assertSame(401, $this->getJson('/nowhere')->status()); // deny by default for an anonymous caller
        $r = $this->getJson('/nowhere', $this->auth());
        $r->assertStatus(404);
        $this->assertSame('PSO_HTTP_NOT_FOUND', $r->json('code'));
        $this->assertSame(413, $this->call('POST', '/catalog/products', [], [], [], ['HTTP_AUTHORIZATION' => 'Bearer ' . self::token('valid token'), 'CONTENT_TYPE' => 'application/json', 'CONTENT_LENGTH' => '5000'], str_repeat('x', 5000))->status());
        $this->assertStringContainsString('pso_http_requests_total', $this->get('/metrics')->getContent());
    }

    public function testOutboxCommitsWithTheDataAndIsRelayedAndConsumed(): void
    {
        $r = $this->postJson('/catalog/products', ['name' => 'Desk', 'price' => '12.50'], $this->auth() + ['X-Correlation-ID' => 'corr-outbox-1']);
        $r->assertStatus(201);
        $this->assertSame(2, OutboxMessage::query()->whereNull('published_at')->count());
        $this->app->make(Handlers::class)->on('catalog.product-created', RecordCreated::class);
        // one worker pass: the relay publishes the stored event, the service's own consumer group receives it
        $this->artisan('pso:work', ['--once' => true])->assertSuccessful();
        /** @var MemoryAdapter $adapter */
        $adapter = $this->app->make(Adapter::class);
        $this->assertCount(2, $adapter->published);
        $byChannel = array_column($adapter->published, 'body', 'channel');
        $live = Envelope::parse($byChannel['channels-events']);
        $this->assertSame(['channels.publish', 'catalog', 'products', 'catalog', 'corr-outbox-1'], [$live->type, $live->source, $live->payload->channel, $live->payload->source, $live->payload->correlationId]);
        $env = Envelope::parse($byChannel['catalog']);
        $this->assertSame(['catalog.product-created', 'catalog', 'corr-outbox-1', '12.50'], [$env->type, $env->source, $env->correlationId, $env->payload->price]);
        $this->assertSame(0, OutboxMessage::query()->whereNull('published_at')->count());
        $this->assertSame(["{$r->json('id')}@corr-outbox-1"], RecordCreated::$seen);
    }
}
