<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\MemoryAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Settings\PsoSettings;

/** Idempotency and retry / dead-letter behaviour of the PHP runtime: the same rules as the TypeScript, Java, Python and .NET runtimes. */
final class DispatchBehaviourTest extends TestCase
{
    /** @return array{Dispatcher, MemoryAdapter} */
    private function runtime(string $channel): array
    {
        $dir = sys_get_temp_dir() . '/pso-behaviour-' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents("{$dir}/orders.events.json", json_encode(['events' => [[
            'name' => 'orders.placed', 'version' => 1, 'channel' => $channel, 'key' => 'orderId',
            'schema' => ['type' => 'object', 'required' => ['orderId'], 'properties' => ['orderId' => ['type' => 'string']]],
        ]]]));
        $s = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'orders', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'redis', 'PSO_DISPATCH_REDIS_URL' => 'redis://unused:6379',
            'PSO_DISPATCH_RETRY_MAX_ATTEMPTS' => '3', 'PSO_DISPATCH_RETRY_INITIAL_DELAY_MS' => '1']);
        $a = new MemoryAdapter();
        return [new Dispatcher($s->service, $s->dispatch, $a, EventRegistry::fromDirectory($dir), new MemoryIdempotencyStore(), null, fn (int $ms) => null), $a];
    }

    /** runs the consumers until the in-memory queues are drained */
    private function drain(Dispatcher $d): void
    {
        $d->work(fn () => null);
    }

    public function testARedeliveredEventIsHandledOnce(): void
    {
        [$d, $a] = $this->runtime('orders-a');
        $seen = [];
        $d->register('orders.placed', function (mixed $p) use (&$seen): void {
            $seen[] = $p->orderId; // JSON objects are objects (stdClass) in the PHP runtime
        });
        $a->declare('orders-a', 'orders');
        $d->publish('orders.placed', ['orderId' => 'o-1'], 'corr-dup-1', null, null, 'evt-dup-1');
        $this->drain($d);
        $first = $a->published[0];
        $a->publishRaw($first['channel'], $first['body'], null, $first['headers'], 'evt-dup-1', null); // the broker delivers it again
        $this->drain($d);
        $this->assertSame(['o-1'], $seen);
        $this->assertSame(1, $d->metrics['duplicates']);
    }

    public function testAFailingHandlerIsRetriedThenDeadLettered(): void
    {
        [$d, $a] = $this->runtime('orders-b');
        $calls = 0;
        $d->register('orders.placed', function () use (&$calls): void {
            $calls++;
            throw new \RuntimeException('no');
        });
        $a->declare('orders-b', 'orders');
        $d->publish('orders.placed', ['orderId' => 'o-2']);
        $this->drain($d);
        $this->assertSame(3, $calls);
        $this->assertSame(1, $d->metrics['deadLettered']);
        $dlq = array_values(array_filter($a->published, fn ($p) => $p['channel'] === 'orders-b.dlq'));
        $this->assertCount(1, $dlq);
        $this->assertSame('3', $dlq[0]['headers']['x-pso-attempts']);
        $this->assertSame('orders-b', $dlq[0]['headers']['x-pso-original-channel']);
        $this->assertStringStartsWith('handler-failed', $dlq[0]['headers']['x-pso-reason']);
    }
}
