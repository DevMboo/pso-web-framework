<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Illuminate\Support\Facades\DB;
use Orchestra\Testbench\TestCase;
use Pso\Dispatch\Adapter;
use Pso\Dispatch\Envelope;
use Pso\Dispatch\MemoryAdapter;
use Pso\Dispatch\PublishResult;
use Pso\Laravel\Outbox;
use Pso\Laravel\OutboxMessage;
use Pso\Laravel\PsoServiceProvider;
use Pso\Settings\PsoSettings;
use Pso\Tests\Unit\ConformanceTest;

/** A broker that can be taken down: the in-memory transport, refusing every publish while $down is true. */
final class FlakyAdapter implements Adapter
{
    public bool $down = false;
    public MemoryAdapter $memory;

    public function __construct()
    {
        $this->memory = new MemoryAdapter();
    }

    public function provider(): string
    {
        return 'memory';
    }

    public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult
    {
        if ($this->down) {
            throw new \RuntimeException('broker down');
        }
        return $this->memory->publishRaw($channel, $body, $key, $headers, $id, $routingKey);
    }

    public function consume(array $subscriptions, callable $continue): void
    {
        $this->memory->consume($subscriptions, $continue);
    }

    public function stop(): void
    {
        $this->memory->stop();
    }

    public function health(): array
    {
        return $this->memory->health();
    }

    public function close(): void
    {
        $this->memory->close();
    }
}

/** Replaying outbox rows the relay gave up on: the API of Outbox and the pso:outbox-failed / pso:outbox-replay commands. */
final class OutboxReplayTest extends TestCase
{
    protected function getPackageProviders($app): array
    {
        return [PsoServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $jwt = ConformanceTest::fixture('jwt/cases.json');
        $env = ['PSO_SERVICE_NAME' => 'catalog', 'PSO_SERVICE_PREFIX' => '/catalog', 'PSO_JWT_ISSUER' => $jwt->issuer, 'PSO_JWT_AUDIENCE' => $jwt->audience,
            'PSO_JWT_JWKS_URI' => 'https://idp.test/jwks', 'PSO_JWT_ALGORITHMS' => 'ES256', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'memory',
            'PSO_DISPATCH_OUTBOX_ENABLED' => 'true', 'PSO_LOG_FORMAT' => 'json'];
        $app['config']->set('database.default', 'testing');
        $app['config']->set('cache.default', 'array');
        $app->singleton(PsoSettings::class, fn () => PsoSettings::fromEnvironment($env));
        $app->singleton(Adapter::class, fn () => new FlakyAdapter());
        @mkdir($app->basePath('dispatch'));
        file_put_contents($app->basePath('dispatch/catalog.events.json'), '{"events":[{"name":"catalog.product-created","version":1,"channel":"catalog","key":"productId","schema":{"type":"object","required":["productId"],"properties":{"productId":{"type":"string"}}}}]}');
    }

    protected function defineDatabaseMigrations(): void
    {
        $this->loadMigrationsFrom(dirname(__DIR__, 2) . '/database/migrations');
    }

    private function store(string $productId): string
    {
        return DB::transaction(fn (): string => $this->app->make(Outbox::class)->publish('catalog.product-created', ['productId' => $productId]));
    }

    private function relay(int $maxAttempts = 20): int
    {
        return Outbox::relayOnce($this->app->make(\Pso\Dispatch\Dispatcher::class), 50, $maxAttempts);
    }

    /**
     * $n rows the relay gave up on (the broker refused every attempt), one published row and one pending row.
     * @return array{0: list<string>, 1: string, 2: string}
     */
    private function failedRows(int $n): array
    {
        /** @var FlakyAdapter $broker */
        $broker = $this->app->make(Adapter::class);
        $failed = [];
        for ($i = 0; $i < $n; $i++) {
            $failed[] = $this->store("f-{$i}");
        }
        $broker->down = true;
        $this->assertSame(0, $this->relay(1));
        $broker->down = false;
        $published = $this->store('ok');
        $this->assertSame(1, $this->relay());
        $pending = $this->store('later');
        $broker->memory->published = [];
        return [$failed, $published, $pending];
    }

    /** @return array<string, array<string, mixed>> */
    private function snapshot(): array
    {
        return OutboxMessage::query()->get()->mapWithKeys(fn (OutboxMessage $r) => [$r->id => $r->getAttributes()])->all();
    }

    public function testAFailedRowIsReplayedAndPublishedOnceWithItsOriginalId(): void
    {
        [$failed, , $pending] = $this->failedRows(1);
        $outbox = $this->app->make(Outbox::class);
        $listed = $outbox->failed();
        $this->assertSame([[$failed[0], 1, 'RuntimeException']], array_map(fn (array $r) => [$r['id'], $r['attempts'], $r['last_error']], $listed));
        $before = $this->snapshot();
        $this->assertSame(['replayed' => $failed, 'skipped' => []], $outbox->replayFailed());
        $after = $this->snapshot();
        $row = $after[$failed[0]];
        $this->assertSame([0, null, null, null], [(int) $row['attempts'], $row['last_error'], $row['failed_at'], $row['published_at']]);
        $this->assertSame([$before[$failed[0]]['envelope'], $before[$failed[0]]['created_at']], [$row['envelope'], $row['created_at']], 'the stored event is not changed');
        unset($before[$failed[0]], $after[$failed[0]]);
        $this->assertEquals($before, $after, 'no other row changes');
        $this->assertSame(2, $this->relay(), 'the replayed row and the pending one');
        /** @var FlakyAdapter $broker */
        $broker = $this->app->make(Adapter::class);
        $ids = array_map(fn (array $m) => Envelope::parse($m['body'])->id, $broker->memory->published);
        sort($ids);
        $expected = [$failed[0], $pending];
        sort($expected);
        $this->assertSame($expected, $ids);
        $this->assertSame(0, $this->relay(), 'published once');
        $this->assertCount(2, $broker->memory->published);
        $this->assertSame([], $outbox->failed());
    }

    public function testReplayByIdTouchesOnlyThatRowAndRefusesRowsThatAreNotFailed(): void
    {
        [$failed, $published, $pending] = $this->failedRows(2);
        $outbox = $this->app->make(Outbox::class);
        $before = $this->snapshot();
        $result = $outbox->replayFailed([$failed[1], $published, $pending, 'no-such-id']);
        $skipped = [$published, $pending, 'no-such-id'];
        sort($skipped);
        $this->assertSame(['replayed' => [$failed[1]], 'skipped' => $skipped], $result);
        $after = $this->snapshot();
        $this->assertSame([0, null, null], [(int) $after[$failed[1]]['attempts'], $after[$failed[1]]['last_error'], $after[$failed[1]]['failed_at']]);
        unset($before[$failed[1]], $after[$failed[1]]);
        $this->assertEquals($before, $after, 'the other failed row, the published row and the pending row are untouched');
        $snapshot = $this->snapshot();
        $this->assertSame([], $outbox->replayFailed([$published])['replayed'], 'a published row is never replayed');
        $this->assertEquals($snapshot, $this->snapshot());
    }

    public function testTheArtisanCommandsListAndReplayWithoutPrintingPayloads(): void
    {
        [$failed, $published] = $this->failedRows(2);
        $this->artisan('pso:outbox-failed')->expectsOutputToContain($failed[0])->expectsOutputToContain('2 failed outbox event(s)')
            ->doesntExpectOutputToContain('f-0')->assertSuccessful();
        $this->artisan('pso:outbox-replay')->assertExitCode(2); // neither ids nor --all: refused
        $this->artisan('pso:outbox-replay', ['id' => [$failed[1]], '--all' => true])->assertExitCode(2);
        $this->assertCount(2, $this->app->make(Outbox::class)->failed(), 'a refused command changes nothing');
        $this->artisan('pso:outbox-replay', ['id' => [$failed[0], $published]])
            ->expectsOutputToContain("replayed 1 failed outbox event(s): {$failed[0]}")->expectsOutputToContain($published)->assertFailed();
        $this->artisan('pso:outbox-replay', ['--all' => true])->expectsOutputToContain("replayed 1 failed outbox event(s): {$failed[1]}")->assertSuccessful();
        $this->assertSame(3, $this->relay());
    }
}
