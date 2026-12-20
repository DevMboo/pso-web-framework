<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Illuminate\Support\Facades\Artisan;
use Orchestra\Testbench\TestCase;
use Pso\Dispatch\ConsumeContext;
use Pso\Dispatch\Dispatcher;
use Pso\Laravel\Handlers;
use Pso\Laravel\PsoServiceProvider;
use Pso\Settings\PsoSettings;

final class NoteOrder
{
    public function handle(object $payload, ConsumeContext $ctx): void
    {
    }
}

/**
 * The Laravel side of the Dispatch backlog over a real Redis: `pso:work` samples at start and publishes the gauges to /metrics through the
 * shared metrics store; `pso:dispatch-backlog` asks the broker now (--json) or prints the worker's last sample (--cached).
 * Skipped unless PSO_TEST_REDIS_URL is set.
 */
final class BacklogLaravelTest extends TestCase
{
    private static string $channel = '';
    private static string $group = '';

    protected function setUp(): void
    {
        if (!getenv('PSO_TEST_REDIS_URL')) {
            $this->markTestSkipped('PSO_TEST_REDIS_URL is not set');
        }
        $u = bin2hex(random_bytes(4));
        self::$channel = "backlog-lv-{$u}";
        self::$group = "billing-{$u}";
        parent::setUp();
    }

    protected function getPackageProviders($app): array
    {
        return [PsoServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $app['config']->set('cache.default', 'array');
        $env = ['PSO_SERVICE_NAME' => 'orders', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'redis', 'PSO_DISPATCH_REDIS_URL' => (string) getenv('PSO_TEST_REDIS_URL')];
        $app->singleton(PsoSettings::class, fn () => PsoSettings::fromEnvironment($env));
        @mkdir($app->basePath('dispatch'));
        foreach (glob($app->basePath('dispatch/*.json')) ?: [] as $f) {
            @unlink($f);
        }
        file_put_contents($app->basePath('dispatch/orders.events.json'), json_encode(['events' => [[
            'name' => 'orders.placed', 'version' => 1, 'channel' => self::$channel, 'key' => 'orderId',
            'schema' => ['type' => 'object', 'required' => ['orderId'], 'properties' => ['orderId' => ['type' => 'string']]],
        ]]]));
        $app->afterResolving(Handlers::class, fn (Handlers $h) => $h->count() === 0 ? $h->on('orders.placed', NoteOrder::class, self::$group) : null);
    }

    protected function tearDown(): void
    {
        // skipped without a broker: setUp stopped before the application existed
        foreach (($this->app === null ? [] : (glob($this->app->basePath('dispatch/*.json')) ?: [])) as $f) {
            @unlink($f);
        }
        parent::tearDown();
    }

    public function testTheWorkerPublishesTheGaugesAndTheCommandAsksTheBroker(): void
    {
        $this->assertSame(0, Artisan::call('pso:work', ['--once' => true, '--no-relay' => true]));
        $metrics = $this->get('/metrics')->assertOk()->getContent();
        $c = self::$channel;
        $g = self::$group;
        $this->assertStringContainsString("# TYPE pso_dispatch_consumer_lag gauge\npso_dispatch_consumer_lag{channel=\"{$c}\",group=\"{$g}\"} 0\n", $metrics);
        $this->assertStringContainsString("pso_dispatch_consumer_pending{channel=\"{$c}\",group=\"{$g}\"} 0\n", $metrics);
        $this->assertStringContainsString("pso_dispatch_dead_letter_depth{channel=\"{$c}.dlq\"} 0\n", $metrics);

        $d = $this->app->make(Dispatcher::class);
        for ($i = 0; $i < 3; $i++) {
            $d->publish('orders.placed', ['orderId' => "o-{$i}"]);
        }
        $this->assertSame(0, Artisan::call('pso:dispatch-backlog', ['--json' => true]));
        $snap = json_decode(Artisan::output(), true);
        $this->assertSame('redis', $snap['provider']);
        $this->assertSame([['channel' => $c, 'group' => $g, 'lag' => 3, 'pending' => 0]], $snap['consumers']);
        $this->assertSame([['channel' => $c, 'deadLetterChannel' => "{$c}.dlq", 'depth' => 0]], $snap['deadLetters']);

        $this->assertSame(0, Artisan::call('pso:dispatch-backlog', ['--cached' => true]));
        $this->assertStringContainsString("lag 0  pending 0  {$c} / {$g}", Artisan::output(), "the worker's sample");
        $this->assertSame(0, Artisan::call('pso:dispatch-backlog'));
        $this->assertStringContainsString("lag 3  pending 0  {$c} / {$g}", Artisan::output());
    }
}
