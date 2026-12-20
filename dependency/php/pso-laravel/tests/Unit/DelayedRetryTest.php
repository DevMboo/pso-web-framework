<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Pso\Dispatch\Adapter;
use Pso\Dispatch\Delivery;
use Pso\Dispatch\DispatchException;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\MemoryAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Dispatch\PublishResult;
use Pso\Dispatch\RetryPolicy;
use Pso\Settings\ConfigurationException;
use Pso\Settings\PsoSettings;

/** Delayed redelivery (PSO_DISPATCH_RETRY_MODE=delayed): the shared fixture support/fixtures/contracts/dispatch/delayed-retry.json and the runtime. */
final class DelayedRetryTest extends TestCase
{
    /** @return array<string, mixed> */
    private static function fixture(): array
    {
        $dir = getenv('PSO_FIXTURES') ?: dirname(__DIR__, 5) . '/support/fixtures/contracts';
        return json_decode((string) file_get_contents("{$dir}/dispatch/delayed-retry.json"), true, 512, JSON_THROW_ON_ERROR);
    }

    /** @return iterable<string, array{array<string, mixed>}> */
    public static function section(string $name): iterable
    {
        foreach (self::fixture()[$name] as $i => $c) {
            yield "{$name} #{$i}" => [$c];
        }
    }

    public static function names(): iterable
    {
        return self::section('names');
    }

    public static function schedules(): iterable
    {
        return self::section('schedules');
    }

    public static function attempts(): iterable
    {
        return self::section('attempts');
    }

    public static function retryHeaders(): iterable
    {
        return self::section('retryHeaders');
    }

    public static function validConfigs(): iterable
    {
        foreach (self::fixture()['config']['valid'] as $i => $c) {
            yield "valid #{$i}" => [$c];
        }
    }

    public static function invalidConfigs(): iterable
    {
        foreach (self::fixture()['config']['invalid'] as $c) {
            yield $c['reason'] => [$c];
        }
    }

    #[DataProvider('names')]
    public function testTopologyNames(array $c): void
    {
        $this->assertSame($c['redis']['delayed'], RetryPolicy::redisDelayedKey($c['channel'], $c['group']));
        $this->assertSame($c['redis']['stream'], RetryPolicy::redisRetryStream($c['channel'], $c['group']));
        $this->assertSame($c['rabbitmq']['retryQueue'], RetryPolicy::rabbitmqRetryQueue($c['rabbitmqPrefix'], $c['channel'], $c['group'], $c['delayMs']));
        $this->assertSame($c['rabbitmq']['queue'], "{$c['rabbitmqPrefix']}{$c['channel']}.{$c['group']}");
        $this->assertSame($c['rabbitmq']['deadLetterRoutingKey'], $c['rabbitmq']['queue']);
        $this->assertSame('', $c['rabbitmq']['deadLetterExchange']);
        $this->assertSame($c['kafka']['topic'], RetryPolicy::kafkaRetryTopic($c['channel'], $c['group'], $c['delayMs']));
        $this->assertSame($c['kafka']['consumerGroup'], RetryPolicy::kafkaRetryGroup($c['group']));
    }

    #[DataProvider('schedules')]
    public function testSchedulesAndTiers(array $c): void
    {
        $r = $c['retry'];
        foreach (['inline', 'delayed'] as $mode) {
            $p = RetryPolicy::create($mode, $r['enabled'], $r['maxAttempts'], $r['initialDelayMs'], $r['maxDelayMs'], (float) $r['multiplier'], $r['delays'] ?? []);
            $got = [];
            for ($n = 1; $n <= count($c['delaysAfterAttempt']); $n++) {
                $got[] = $p->delayFor($n);
            }
            $this->assertSame($c['delaysAfterAttempt'], $got, $c['name']);
            $this->assertSame($c['tiers'], $p->tiers(), $c['name']);
        }
    }

    #[DataProvider('attempts')]
    public function testAttemptHeader(array $c): void
    {
        $this->assertSame($c['attempt'], RetryPolicy::attemptOf($c['headers'], $c['group'], $c['maxAttempts']));
    }

    #[DataProvider('retryHeaders')]
    public function testRetryHeaders(array $c): void
    {
        $got = RetryPolicy::retryHeaders($c['original'], $c['channel'], $c['group'], $c['nextAttempt'], $c['nowMs'], $c['delayMs']);
        ksort($got);
        $want = $c['scheduled'];
        ksort($want);
        $this->assertSame($want, $got);
    }

    /** @return array<string, string> */
    private static function env(array $c): array
    {
        $e = ['PSO_SERVICE_NAME' => 'orders', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'memory', 'PSO_DISPATCH_RETRY_MODE' => $c['mode'],
            'PSO_DISPATCH_RETRY_MAX_ATTEMPTS' => (string) ($c['maxAttempts'] ?? 3)];
        if (isset($c['delays'])) {
            $e['PSO_DISPATCH_RETRY_DELAYS'] = implode(',', $c['delays']);
        }
        return $e;
    }

    #[DataProvider('validConfigs')]
    public function testValidConfig(array $c): void
    {
        $p = RetryPolicy::create($c['mode'], true, $c['maxAttempts'] ?? 3, 1000, 30_000, 2.0, $c['delays'] ?? []);
        $this->assertSame($c['mode'], $p->mode);
        $s = PsoSettings::fromEnvironment(self::env($c));
        $this->assertSame($c['mode'], $s->dispatch['retryMode']);
        $this->assertSame(array_map([RetryPolicy::class, 'parseDuration'], $c['delays'] ?? []), RetryPolicy::fromSettings($s->dispatch)->delays);
    }

    #[DataProvider('invalidConfigs')]
    public function testInvalidConfig(array $c): void
    {
        try {
            RetryPolicy::create($c['mode'], true, $c['maxAttempts'] ?? 3, 1000, 30_000, 2.0, $c['delays'] ?? []);
            $this->fail('accepted: ' . $c['reason']);
        } catch (DispatchException $e) {
            $this->assertSame('PSO_DISPATCH_RETRY', $e->codeName);
        }
        try {
            PsoSettings::fromEnvironment(self::env($c));
            $this->fail('the settings accepted: ' . $c['reason']);
        } catch (ConfigurationException $e) {
            $this->assertStringContainsString('PSO_DISPATCH_RETRY', $e->getMessage());
        }
    }

    public function testDefaultsAreInline(): void
    {
        $s = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'orders']);
        $this->assertSame('inline', $s->dispatch['retryMode']);
        $this->assertSame([], $s->dispatch['retryDelays']);
        $this->assertFalse(RetryPolicy::fromSettings($s->dispatch)->delayed());
    }

    // ---------------------------------------------------------------- the runtime (in-process transport)
    private function runtime(string $channel, Adapter $a, array $env = []): Dispatcher
    {
        $dir = sys_get_temp_dir() . '/pso-delayed-' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents("{$dir}/orders.events.json", json_encode(['events' => [[
            'name' => 'orders.placed', 'version' => 1, 'channel' => $channel, 'key' => 'orderId',
            'schema' => ['type' => 'object', 'required' => ['orderId'], 'properties' => ['orderId' => ['type' => 'string']]],
        ]]]));
        $s = PsoSettings::fromEnvironment($env + ['PSO_SERVICE_NAME' => 'orders', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'memory',
            'PSO_DISPATCH_RETRY_MAX_ATTEMPTS' => '3', 'PSO_DISPATCH_RETRY_INITIAL_DELAY_MS' => '1']);
        return new Dispatcher($s->service, $s->dispatch, $a, EventRegistry::fromDirectory($dir), new MemoryIdempotencyStore(), null, fn (int $ms) => null);
    }

    public function testDelayedModeRunsOncePerDeliveryThenDeadLetters(): void
    {
        $a = new MemoryAdapter();
        $d = $this->runtime('orders-d', $a, ['PSO_DISPATCH_RETRY_MODE' => 'delayed', 'PSO_DISPATCH_RETRY_DELAYS' => '100ms']);
        $seen = [];
        $d->register('orders.placed', function (mixed $p, $ctx) use (&$seen): void {
            $seen[] = [$p->orderId, $ctx->attempt, microtime(true)];
            if ($p->orderId === 'bad') {
                throw new \RuntimeException('no');
            }
        });
        $a->declare('orders-d', 'orders');
        $d->publish('orders.placed', ['orderId' => 'bad']);
        $d->publish('orders.placed', ['orderId' => 'ok']);
        $d->work(fn () => null);
        $bad = array_values(array_filter($seen, fn ($x) => $x[0] === 'bad'));
        $this->assertSame([1, 2, 3], array_column($bad, 1));
        $this->assertGreaterThanOrEqual(0.09, $bad[1][2] - $bad[0][2]);
        $this->assertSame('ok', $seen[1][0], 'the other message is handled before the retry');
        $this->assertSame(2, $d->metrics['retried']);
        $dlq = array_values(array_filter($a->published, fn ($p) => $p['channel'] === 'orders-d.dlq'));
        $this->assertCount(1, $dlq);
        $this->assertSame('3', $dlq[0]['headers']['x-pso-attempts']);
        $this->assertSame('handler-failed:RuntimeException', $dlq[0]['headers']['x-pso-reason']);
    }

    public function testATransportWithoutDelayedRetriesIsRefused(): void
    {
        $plain = new class () implements Adapter {
            public function provider(): string
            {
                return 'plain';
            }

            public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult
            {
                return new PublishResult('x', $channel, 'plain', 'none');
            }

            public function consume(array $subscriptions, callable $continue): void
            {
            }

            public function stop(): void
            {
            }

            public function health(): array
            {
                return ['up' => true, 'detail' => ''];
            }

            public function close(): void
            {
            }
        };
        $d = $this->runtime('orders-e', $plain, ['PSO_DISPATCH_RETRY_MODE' => 'delayed', 'PSO_DISPATCH_RETRY_DELAYS' => '1s']);
        $d->register('orders.placed', fn () => null);
        try {
            $d->work(fn () => null);
            $this->fail('accepted');
        } catch (DispatchException $e) {
            $this->assertSame('PSO_DISPATCH_RETRY_MODE', $e->codeName);
        }
    }

    public function testASchedulingFailureLeavesTheMessageUnacknowledged(): void
    {
        $a = new MemoryAdapter();
        $d = $this->runtime('orders-f', $a, ['PSO_DISPATCH_RETRY_MODE' => 'delayed', 'PSO_DISPATCH_RETRY_DELAYS' => '1s']);
        $d->register('orders.placed', function (): void {
            throw new \RuntimeException('no');
        });
        $body = $d->prepare('orders.placed', ['orderId' => 'x'])->body;
        $out = [];
        $d->process(new Delivery('orders-f', $body, [], function () use (&$out): void {
            $out[] = 'ack';
        }, function () use (&$out): void {
            $out[] = 'nack';
        }, function (): void {
            throw new \RuntimeException('broker down');
        }), 'orders', [['type' => 'orders.placed', 'group' => 'orders', 'invoke' => function (): void {
            throw new \RuntimeException('no');
        }, 'requireVerified' => false, 'name' => 'x']]);
        $this->assertSame(['nack'], $out);
        $this->assertSame(0, $d->metrics['deadLettered']);
    }
}
