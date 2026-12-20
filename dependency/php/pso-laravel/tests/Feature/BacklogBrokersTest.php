<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Pso\Dispatch\Adapter;
use Pso\Dispatch\BacklogProbe;
use Pso\Dispatch\BacklogSampler;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\KafkaAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Dispatch\RabbitMqAdapter;
use Pso\Dispatch\RedisStreamsAdapter;
use Pso\Settings\PsoSettings;

/**
 * Consumer lag and dead-letter depth read from real brokers (the scenario every runtime runs): a caught-up group has lag 0; with its
 * consumer stopped, 5 published messages are lag 5; a consumer of the same group brings it back to 0; a message whose handler always
 * fails ends in <channel>.dlq: depth 1. Skipped unless PSO_TEST_REDIS_URL / PSO_TEST_RABBITMQ_URL / PSO_TEST_KAFKA_BROKERS are set
 * (`node support/scripts/dispatch-brokers.mjs up --kinds redis,rabbitmq,kafka`; inside Docker use host.docker.internal, or --network host
 * for Kafka, whose broker advertises 127.0.0.1).
 */
final class BacklogBrokersTest extends TestCase
{
    public static function providers(): iterable
    {
        foreach (['redis' => 'PSO_TEST_REDIS_URL', 'rabbitmq' => 'PSO_TEST_RABBITMQ_URL', 'kafka' => 'PSO_TEST_KAFKA_BROKERS'] as $p => $var) {
            yield $p => [$p, $var];
        }
    }

    private function adapter(string $provider): Adapter&BacklogProbe
    {
        return match ($provider) {
            'redis' => new RedisStreamsAdapter((string) getenv('PSO_TEST_REDIS_URL'), 100_000, 60_000, 500),
            'rabbitmq' => new RabbitMqAdapter((string) getenv('PSO_TEST_RABBITMQ_URL')),
            default => new KafkaAdapter(explode(',', (string) getenv('PSO_TEST_KAFKA_BROKERS')), 'pso-backlog-test-php'),
        };
    }

    private function dispatcher(string $provider, string $dir, string $group, callable $handler): Dispatcher
    {
        $s = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'orders', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'memory',
            'PSO_DISPATCH_RETRY_MAX_ATTEMPTS' => '2', 'PSO_DISPATCH_RETRY_INITIAL_DELAY_MS' => '20']);
        $d = new Dispatcher($s->service, $s->dispatch, $this->adapter($provider), EventRegistry::fromDirectory($dir), new MemoryIdempotencyStore());
        $d->register('orders.placed', $handler, $group);
        return $d;
    }

    /** Runs the worker loop until $done() (or $timeout seconds); $first runs once the subscriptions are declared. */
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

    /** @return array{lag: ?int, pending: ?int, depth: ?int, errors: list<string>} */
    private static function read(BacklogSampler $s): array
    {
        $snap = $s->sampleNow();
        return ['lag' => $snap['consumers'][0]['lag'], 'pending' => $snap['consumers'][0]['pending'], 'depth' => $snap['deadLetters'][0]['depth'],
            'errors' => array_values(array_filter(array_merge(array_column($snap['consumers'], 'error'), array_column($snap['deadLetters'], 'error'))))];
    }

    /** Samples until $ok (brokers update their statistics asynchronously: RabbitMQ's counts, Kafka's committed offsets). */
    private static function until(BacklogSampler $s, callable $ok, float $seconds = 15.0): array
    {
        $end = microtime(true) + $seconds;
        do {
            $r = self::read($s);
            if ($ok($r)) {
                return $r;
            }
            usleep(250_000);
        } while (microtime(true) < $end);
        return $r;
    }

    #[DataProvider('providers')]
    public function testLagAndDeadLetterDepth(string $provider, string $var): void
    {
        if (!getenv($var)) {
            $this->markTestSkipped("{$var} is not set");
        }
        $u = bin2hex(random_bytes(4));
        [$channel, $group] = ["backlog-{$u}", "g-{$u}"];
        $dir = sys_get_temp_dir() . "/pso-backlog-{$u}";
        mkdir($dir);
        file_put_contents("{$dir}/orders.events.json", json_encode(['events' => [[
            'name' => 'orders.placed', 'version' => 1, 'channel' => $channel, 'key' => 'orderId',
            'schema' => ['type' => 'object', 'required' => ['orderId'], 'properties' => ['orderId' => ['type' => 'string']]],
        ]]]));
        $handled = [];
        $handler = function (mixed $p) use (&$handled): void {
            $handled[] = $p->orderId;
            if (str_starts_with($p->orderId, 'bad')) {
                throw new \RuntimeException('always fails');
            }
        };
        $slow = $provider === 'kafka' ? 60.0 : 20.0;

        // a consumer of the group handles one message: caught up
        $d = $this->dispatcher($provider, $dir, $group, $handler);
        $probe = $this->adapter($provider);
        $sampler = new BacklogSampler($probe, $provider, BacklogSampler::targets($d), ['intervalMs' => 15_000, 'timeoutMs' => 5_000]);
        $this->assertSame([['channel' => $channel, 'group' => $group]], BacklogSampler::targets($d));
        $this->work($d, fn () => $d->publish('orders.placed', ['orderId' => 'first']), fn () => $handled === ['first'], $slow);
        $this->assertSame(['first'], $handled);
        $r = self::until($sampler, fn ($r) => $r['lag'] === 0);
        $this->assertSame(0, $r['lag'], json_encode($r));
        $this->assertSame([], $r['errors']);
        $this->assertSame(0, $r['depth'], 'nothing dead-lettered yet');
        $this->assertSame($provider === 'redis' ? 0 : null, $r['pending'], 'pending: Redis only');

        // the consumer is stopped: 5 published messages wait for the group
        $pub = $this->dispatcher($provider, $dir, $group, $handler);
        for ($i = 1; $i <= 5; $i++) {
            $pub->publish('orders.placed', ['orderId' => "o-{$i}"]);
        }
        $pub->adapter->close();
        $r = self::until($sampler, fn ($r) => $r['lag'] === 5);
        $this->assertSame(5, $r['lag'], json_encode($r));

        // a consumer of the same group catches up
        $d2 = $this->dispatcher($provider, $dir, $group, $handler);
        $this->work($d2, fn () => null, fn () => count($handled) >= 6, $slow);
        $this->assertCount(6, $handled);
        $r = self::until($sampler, fn ($r) => $r['lag'] === 0);
        $this->assertSame(0, $r['lag'], json_encode($r));

        // a message whose handler always fails: retried, then dead-lettered
        $d3 = $this->dispatcher($provider, $dir, $group, $handler);
        $this->work($d3, fn () => $d3->publish('orders.placed', ['orderId' => 'bad-1']), fn () => $d3->metrics['deadLettered'] === 1, $slow);
        $this->assertSame(1, $d3->metrics['deadLettered']);
        $r = self::until($sampler, fn ($r) => $r['depth'] === 1 && $r['lag'] === 0);
        $this->assertSame(1, $r['depth'], json_encode($r));
        $this->assertSame(0, $r['lag'], json_encode($r));
        $this->assertSame([], $r['errors']);

        $text = BacklogSampler::prometheus($sampler->snapshot());
        $this->assertStringContainsString("pso_dispatch_consumer_lag{channel=\"{$channel}\",group=\"{$group}\"} 0", $text);
        $this->assertStringContainsString("pso_dispatch_dead_letter_depth{channel=\"{$channel}.dlq\"} 1", $text);
        $probe->close();
    }

    #[DataProvider('providers')]
    public function testAGroupThatDoesNotExistIsNullWithAReason(string $provider, string $var): void
    {
        if (!getenv($var)) {
            $this->markTestSkipped("{$var} is not set");
        }
        $u = bin2hex(random_bytes(4));
        $probe = $this->adapter($provider);
        $snap = (new BacklogSampler($probe, $provider, [['channel' => "nothing-{$u}", 'group' => "g-{$u}"]], ['intervalMs' => 15_000, 'timeoutMs' => 5_000]))->sampleNow();
        $this->assertNull($snap['consumers'][0]['lag']);
        $this->assertContains($snap['consumers'][0]['error'], ['PSO_DISPATCH_GROUP_MISSING', 'PSO_DISPATCH_TOPIC_MISSING']);
        $this->assertSame(0, $snap['deadLetters'][0]['depth'], 'no dead-letter channel yet: 0');
        $probe->close();
    }

    public function testAnUnreachableBrokerIsNullTimeoutWithinTheDeadline(): void
    {
        $probe = new RedisStreamsAdapter('redis://10.255.255.1:6379'); // a non-routable address: the connection never completes
        $t0 = microtime(true);
        $snap = (new BacklogSampler($probe, 'redis', [['channel' => 'a', 'group' => 'g'], ['channel' => 'b', 'group' => 'g']], ['intervalMs' => 15_000, 'timeoutMs' => 500]))->sampleNow();
        $this->assertLessThan(1.5, microtime(true) - $t0, 'bounded by the deadline');
        foreach ([...$snap['consumers'], ...$snap['deadLetters']] as $x) {
            $this->assertNull(array_key_exists('lag', $x) ? $x['lag'] : $x['depth']);
            $this->assertNotEmpty($x['error']);
        }
        $this->assertStringNotContainsString('10.255.255.1', json_encode($snap), 'never the address');
    }
}
