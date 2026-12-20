<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Pso\Dispatch\BacklogProbe;
use Pso\Dispatch\BacklogSampler;
use Pso\Dispatch\DispatchException;
use Pso\Settings\ConfigurationException;

final class FakeProbe implements BacklogProbe
{
    /** @var list<string> */
    public array $asked = [];
    /** @var array<string, mixed> channel|group or dlq => answer, or a Throwable */
    public array $answers = [];
    /** seconds each question takes (advances the fake clock) */
    public float $takes = 0.0;
    public float $now = 1000.0;

    public function consumerBacklog(string $channel, string $group, float $timeout): array
    {
        return $this->answer("{$channel}|{$group}", $timeout) ?? ['lag' => 0, 'pending' => null];
    }

    public function deadLetterDepth(string $deadLetterChannel, float $timeout): int
    {
        return $this->answer($deadLetterChannel, $timeout) ?? 0;
    }

    private function answer(string $k, float $timeout): mixed
    {
        $this->asked[] = $k;
        $a = $this->answers[$k] ?? null;
        $this->now += min($this->takes, $timeout);
        if ($a instanceof \Throwable) {
            throw $a;
        }
        return $a;
    }
}

final class BacklogSamplerTest extends TestCase
{
    public function testSettingsDefaultsAndValidation(): void
    {
        $this->assertSame(['intervalMs' => 15_000, 'timeoutMs' => 2_000], BacklogSampler::settings([]));
        $this->assertSame(['intervalMs' => 0, 'timeoutMs' => 2_000], BacklogSampler::settings(['PSO_DISPATCH_BACKLOG_INTERVAL' => '0s']));
        $this->assertSame(['intervalMs' => 1_000, 'timeoutMs' => 1_000], BacklogSampler::settings(['PSO_DISPATCH_BACKLOG_INTERVAL' => '1s']), 'timeout defaults to min(2s, interval)');
        $this->assertSame(['intervalMs' => 60_000, 'timeoutMs' => 500], BacklogSampler::settings(['PSO_DISPATCH_BACKLOG_INTERVAL' => '1m', 'PSO_DISPATCH_BACKLOG_TIMEOUT' => '500ms']));
        foreach ([['PSO_DISPATCH_BACKLOG_INTERVAL' => '500ms'], ['PSO_DISPATCH_BACKLOG_INTERVAL' => '2h'], ['PSO_DISPATCH_BACKLOG_INTERVAL' => 'often'],
            ['PSO_DISPATCH_BACKLOG_TIMEOUT' => '50ms'], ['PSO_DISPATCH_BACKLOG_TIMEOUT' => '31s', 'PSO_DISPATCH_BACKLOG_INTERVAL' => '1m'],
            ['PSO_DISPATCH_BACKLOG_INTERVAL' => '2s', 'PSO_DISPATCH_BACKLOG_TIMEOUT' => '3s']] as $env) {
            try {
                BacklogSampler::settings($env);
                $this->fail('accepted ' . json_encode($env));
            } catch (ConfigurationException $e) {
                $this->assertStringContainsString('PSO_DISPATCH_BACKLOG_', $e->getMessage());
            }
        }
    }

    private function sampler(FakeProbe $p, array $targets, int $intervalMs = 15_000, int $timeoutMs = 2_000, bool $deadLetter = true): BacklogSampler
    {
        return new BacklogSampler($p, 'fake', $targets, ['intervalMs' => $intervalMs, 'timeoutMs' => $timeoutMs], $deadLetter, fn () => $p->now);
    }

    public function testASampleAsksEachGroupAndEachDeadLetterChannelOnce(): void
    {
        $p = new FakeProbe();
        $p->answers = ['orders|billing' => ['lag' => 5, 'pending' => 2], 'orders.dlq' => 1];
        $s = $this->sampler($p, [['channel' => 'orders', 'group' => 'billing'], ['channel' => 'orders', 'group' => 'billing'], ['channel' => 'orders', 'group' => 'mail']]);
        $snap = $s->sampleNow();
        $this->assertSame(['orders|billing', 'orders|mail', 'orders.dlq'], $p->asked);
        $this->assertSame([['channel' => 'orders', 'group' => 'billing', 'lag' => 5, 'pending' => 2], ['channel' => 'orders', 'group' => 'mail', 'lag' => 0, 'pending' => null]], $snap['consumers']);
        $this->assertSame([['channel' => 'orders', 'deadLetterChannel' => 'orders.dlq', 'depth' => 1]], $snap['deadLetters']);
        $this->assertSame('fake', $snap['provider']);
        $this->assertSame($snap, $s->snapshot());
        $this->assertSame("# TYPE pso_dispatch_consumer_lag gauge\npso_dispatch_consumer_lag{channel=\"orders\",group=\"billing\"} 5\npso_dispatch_consumer_lag{channel=\"orders\",group=\"mail\"} 0\n"
            . "# TYPE pso_dispatch_consumer_pending gauge\npso_dispatch_consumer_pending{channel=\"orders\",group=\"billing\"} 2\n"
            . "# TYPE pso_dispatch_dead_letter_depth gauge\npso_dispatch_dead_letter_depth{channel=\"orders.dlq\"} 1\n", BacklogSampler::prometheus($snap));
    }

    public function testAFailureIsNullWithTheCodeOrTypeNeverTheMessage(): void
    {
        $p = new FakeProbe();
        $p->answers = ['a|g' => new DispatchException('PSO_DISPATCH_GROUP_MISSING', 'redis://user:pw@host'), 'b|g' => new \RuntimeException('amqp://user:pw@host'), 'a.dlq' => new \LogicException('x')];
        $snap = $this->sampler($p, [['channel' => 'a', 'group' => 'g'], ['channel' => 'b', 'group' => 'g']])->sampleNow();
        $this->assertSame(['channel' => 'a', 'group' => 'g', 'lag' => null, 'pending' => null, 'error' => 'PSO_DISPATCH_GROUP_MISSING'], $snap['consumers'][0]);
        $this->assertSame('RuntimeException', $snap['consumers'][1]['error']);
        $this->assertSame(['channel' => 'a', 'deadLetterChannel' => 'a.dlq', 'depth' => null, 'error' => 'LogicException'], $snap['deadLetters'][0]);
        $this->assertStringNotContainsString('pw@', json_encode($snap));
        $text = BacklogSampler::prometheus($snap);
        $this->assertStringNotContainsString('channel="a",group="g"', $text, 'a null value is no series (never 0)');
        $this->assertStringNotContainsString('a.dlq', $text);
        $this->assertStringContainsString('pso_dispatch_dead_letter_depth{channel="b.dlq"} 0', $text);
    }

    public function testTheSampleDeadlineStopsAskingAnUnreachableBroker(): void
    {
        $p = new FakeProbe();
        $p->takes = 5.0; // every question hangs until its socket deadline
        $p->answers = ['a|g' => new \RuntimeException('read timeout'), 'b|g' => new \RuntimeException('read timeout')];
        $snap = $this->sampler($p, [['channel' => 'a', 'group' => 'g'], ['channel' => 'b', 'group' => 'g']], 15_000, 2_000)->sampleNow();
        $this->assertSame(['a|g'], $p->asked, 'once the deadline has passed nothing else is asked');
        $this->assertSame(['timeout', 'timeout'], array_column($snap['consumers'], 'error'));
        $this->assertSame(['timeout', 'timeout'], array_column($snap['deadLetters'], 'error'));
        $this->assertSame(2000, $snap['durationMs']);
    }

    public function testTickSamplesAtOnceThenEveryIntervalAfterTheLastSampleEnded(): void
    {
        $p = new FakeProbe();
        $p->takes = 1.0;
        $s = $this->sampler($p, [['channel' => 'a', 'group' => 'g']], 10_000, 2_000, false);
        $this->assertNotNull($s->tick(), 'first sample at start');
        $this->assertSame(['a|g'], $p->asked, 'no dead-letter question when dead letters are off');
        $p->now += 9.5;
        $this->assertNull($s->tick());
        $p->now += 0.6;
        $this->assertNotNull($s->tick());
        $this->assertCount(2, $p->asked);
        $this->assertNull($this->sampler($p, [['channel' => 'a', 'group' => 'g']], 0)->tick(), 'interval 0 = off');
    }

    public function testNoConsumerIsAnEmptyCompleteSample(): void
    {
        $p = new FakeProbe();
        $snap = $this->sampler($p, [])->sampleNow();
        $this->assertSame([], $snap['consumers']);
        $this->assertSame([], $snap['deadLetters']);
        $this->assertSame([], $p->asked);
        $this->assertSame('', BacklogSampler::prometheus($snap));
    }
}
