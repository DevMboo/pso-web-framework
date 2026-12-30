<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Pso\Dispatch\Adapter;
use Pso\Dispatch\DelayedRetry;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\KafkaAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Dispatch\PublishResult;
use Pso\Dispatch\RabbitMqAdapter;
use Pso\Dispatch\RedisStreamsAdapter;
use Pso\Settings\PsoSettings;

/** Records the dead letters the runtime publishes (the real broker still receives them). */
final class DeadLetterSpy implements Adapter, DelayedRetry
{
    /** @var list<array<string, string>> */
    public array $dead = [];

    public function __construct(public readonly Adapter $inner)
    {
    }

    public function provider(): string
    {
        return $this->inner->provider();
    }

    public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult
    {
        $r = $this->inner->publishRaw($channel, $body, $key, $headers, $id, $routingKey);
        if (str_ends_with($channel, '.dlq')) {
            $this->dead[] = $headers;
        }
        return $r;
    }

    public function consume(array $subscriptions, callable $continue): void
    {
        $this->inner->consume($subscriptions, $continue);
    }

    public function stop(): void
    {
        $this->inner->stop();
    }

    public function health(): array
    {
        return $this->inner->health();
    }

    public function close(): void
    {
        $this->inner->close();
    }
}

/**
 * Delayed redelivery against real brokers. Skipped unless PSO_TEST_REDIS_URL / PSO_TEST_RABBITMQ_URL / PSO_TEST_KAFKA_BROKERS are set
 * (`node support/scripts/dispatch-brokers.mjs up --kinds redis,rabbitmq,kafka`; inside Docker use host.docker.internal, or --network host
 * for Kafka, whose broker advertises 127.0.0.1).
 */
final class DelayedRetryBrokersTest extends TestCase
{
    private const DELAY_MS = 1000;
    private const SLACK = ['redis' => 3.0, 'rabbitmq' => 3.0, 'kafka' => 25.0];

    public static function providers(): iterable
    {
        foreach (['redis' => 'PSO_TEST_REDIS_URL', 'rabbitmq' => 'PSO_TEST_RABBITMQ_URL', 'kafka' => 'PSO_TEST_KAFKA_BROKERS'] as $p => $var) {
            yield $p => [$p, $var];
        }
    }

    private function adapter(string $provider): Adapter
    {
        return match ($provider) {
            'redis' => new RedisStreamsAdapter((string) getenv('PSO_TEST_REDIS_URL'), 100_000, 60_000, 500),
            'rabbitmq' => new RabbitMqAdapter((string) getenv('PSO_TEST_RABBITMQ_URL')),
            default => new KafkaAdapter(explode(',', (string) getenv('PSO_TEST_KAFKA_BROKERS')), 'pso-delayed-test-php'),
        };
    }

    /** @return array{Dispatcher, DeadLetterSpy} */
    private function runtime(string $provider, string $channel, string $group, callable $handler, array $env = []): array
    {
        $dir = sys_get_temp_dir() . '/pso-delayed-brokers-' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents("{$dir}/orders.events.json", json_encode(['events' => [[
            'name' => 'orders.placed', 'version' => 1, 'channel' => $channel, 'key' => 'orderId',
            'schema' => ['type' => 'object', 'required' => ['orderId'], 'properties' => ['orderId' => ['type' => 'string']]],
        ]]]));
        $s = PsoSettings::fromEnvironment($env + ['PSO_SERVICE_NAME' => 'orders', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'memory',
            'PSO_DISPATCH_RETRY_MAX_ATTEMPTS' => '3', 'PSO_DISPATCH_RETRY_INITIAL_DELAY_MS' => '50']);
        $a = new DeadLetterSpy($this->adapter($provider));
        $d = new Dispatcher($s->service, $s->dispatch, $a, EventRegistry::fromDirectory($dir), new MemoryIdempotencyStore());
        $d->register('orders.placed', $handler, $group);
        return [$d, $a];
    }

    /** Runs the worker loop; $first runs once the subscriptions are declared, it stops when $done() or after $timeout seconds. */
    private function work(Dispatcher $d, callable $first, callable $done, float $timeout): void
    {
        $end = microtime(true) + $timeout;
        $started = false;
        $d->work(function () use ($d, $first, $done, $end, &$started): void {
            if (!$started) {
                $started = true;
                $first();
            }
            if ($done() || microtime(true) > $end) {
                $d->stop();
            }
        });
        $d->adapter->close();
    }

    /** @return array{string, string} */
    private static function names(): array
    {
        $u = bin2hex(random_bytes(4));
        return ["drp-{$u}", "g-{$u}"];
    }

    private function need(string $var): void
    {
        if (!getenv($var)) {
            $this->markTestSkipped("{$var} is not set");
        }
    }

    #[DataProvider('providers')]
    public function testDelayedRedelivery(string $provider, string $var): void
    {
        $this->need($var);
        [$channel, $group] = self::names();
        $seen = [];
        [$d, $a] = $this->runtime($provider, $channel, $group, function (mixed $p, $ctx) use (&$seen): void {
            $seen[] = [$p->orderId, $ctx->attempt, microtime(true)];
            if (str_starts_with($p->orderId, 'bad')) {
                throw new \RuntimeException('no');
            }
        }, ['PSO_DISPATCH_RETRY_MODE' => 'delayed', 'PSO_DISPATCH_RETRY_DELAYS' => self::DELAY_MS . 'ms']);
        $this->work($d, function () use ($d): void {
            $d->publish('orders.placed', ['orderId' => 'bad-1']);
            $d->publish('orders.placed', ['orderId' => 'bad-2']);
            $d->publish('orders.placed', ['orderId' => 'ok']);
        }, fn () => count($a->dead) >= 2, 2 * self::DELAY_MS / 1000 + 2 * self::SLACK[$provider] + 20);
        $this->assertCount(2, $a->dead, json_encode($seen));
        foreach (['bad-1', 'bad-2'] as $id) {
            $bad = array_values(array_filter($seen, fn ($x) => $x[0] === $id));
            $this->assertSame([1, 2, 3], array_column($bad, 1), $id);
            for ($i = 1; $i < 3; $i++) {
                $gap = $bad[$i][2] - $bad[$i - 1][2];
                $this->assertGreaterThanOrEqual(self::DELAY_MS / 1000 - 0.1, $gap);
                $this->assertLessThanOrEqual(self::DELAY_MS / 1000 + self::SLACK[$provider], $gap);
            }
        }
        $ok = array_values(array_filter($seen, fn ($x) => $x[0] === 'ok'));
        $second = array_values(array_filter($seen, fn ($x) => $x[0] === 'bad-1' && $x[1] === 2));
        $this->assertLessThan($second[0][2], $ok[0][2], 'another message is handled while the retry waits');
        foreach ($a->dead as $h) {
            $this->assertSame('3', $h['x-pso-attempts']);
            $this->assertSame('handler-failed:RuntimeException', $h['x-pso-reason']);
            $this->assertSame($group, $h['x-pso-group']);
            $this->assertSame($channel, $h['x-pso-original-channel']);
        }
        $this->assertSame(4, $d->metrics['retried']);
    }

    #[DataProvider('providers')]
    public function testAScheduledRetrySurvivesAConsumerRestart(string $provider, string $var): void
    {
        $this->need($var);
        [$channel, $group] = self::names();
        $env = ['PSO_DISPATCH_RETRY_MODE' => 'delayed', 'PSO_DISPATCH_RETRY_DELAYS' => '2s'];
        $first = [];
        [$d1] = $this->runtime($provider, $channel, $group, function (mixed $p, $ctx) use (&$first): void {
            $first[] = $ctx->attempt;
            throw new \RuntimeException('no');
        }, $env);
        $this->work($d1, fn () => $d1->publish('orders.placed', ['orderId' => 'r-1']), fn () => $d1->metrics['retried'] === 1, 30);
        $this->assertSame([1], $first);
        $later = [];
        [$d2, $a2] = $this->runtime($provider, $channel, $group, function (mixed $p, $ctx) use (&$later): void {
            $later[] = $ctx->attempt;
        }, $env);
        $this->work($d2, fn () => null, fn () => $later !== [], 15 + self::SLACK[$provider]);
        $this->assertSame([2], $later);
        $this->assertSame([], $a2->dead);
    }

    #[DataProvider('providers')]
    public function testInlineModeIsUnchanged(string $provider, string $var): void
    {
        $this->need($var);
        [$channel, $group] = self::names();
        $attempts = [];
        [$d, $a] = $this->runtime($provider, $channel, $group, function (mixed $p, $ctx) use (&$attempts): void {
            $attempts[] = $ctx->attempt;
            throw new \RuntimeException('no');
        });
        $this->work($d, fn () => $d->publish('orders.placed', ['orderId' => 'i-1']), fn () => count($a->dead) === 1, 15 + self::SLACK[$provider]);
        $this->assertSame([1, 2, 3], $attempts);
        $this->assertSame('3', $a->dead[0]['x-pso-attempts']);
        if ($provider === 'redis') { // no delay topology for an inline group
            $r = RedisStreamsAdapter::connect((string) getenv('PSO_TEST_REDIS_URL'));
            $this->assertSame(0, (int) $r->executeRaw(['EXISTS', "{$channel}:retry:{$group}", "{$channel}:retry:{$group}:delayed"]));
        }
    }

    /** A Redis that comes back without its data has no groups any more (NOGROUP at every read): deleting the streams does the same to one consumer. */
    public function testRedisLostTheConsumerGroup(): void
    {
        $this->need('PSO_TEST_REDIS_URL');
        [$channel, $group] = self::names();
        $seen = [];
        $next = 1;
        [$d] = $this->runtime('redis', $channel, $group, function (mixed $p, $ctx) use (&$seen): void {
            $seen[] = "{$p->orderId}:{$ctx->attempt}";
            if (str_starts_with($p->orderId, 'retry') && $ctx->attempt === 1) {
                throw new \RuntimeException('no');
            }
        }, ['PSO_DISPATCH_RETRY_MODE' => 'delayed', 'PSO_DISPATCH_RETRY_DELAYS' => '200ms']);
        $admin = RedisStreamsAdapter::connect((string) getenv('PSO_TEST_REDIS_URL'));
        $publish = function () use ($d, &$next): void {
            $d->publish('orders.placed', ['orderId' => "ok-{$next}"]);
            $d->publish('orders.placed', ['orderId' => "retry-{$next}"]);
        };
        $this->work($d, $publish, function () use (&$seen, &$next, $publish, $admin, $channel, $group): bool {
            if (!in_array("ok-{$next}:1", $seen, true) || !in_array("retry-{$next}:2", $seen, true)) {
                return false;
            }
            if ($next === 3) {
                return true;
            }
            $next++;
            $admin->del([$channel, \Pso\Dispatch\RetryPolicy::redisRetryStream($channel, $group)]);
            $publish();
            return false;
        }, 30);
        $admin->disconnect();
        self::assertCount(9, $seen, implode(' ', $seen));
        self::assertContains('retry-3:2', $seen);
    }
}
