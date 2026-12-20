<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** In-process transport for tests (refused in production). Every group of a channel receives each message once. */
final class MemoryAdapter implements Adapter, DelayedRetry
{
    /** @var list<array{channel: string, body: string, headers: array<string, string>}> */
    public array $published = [];
    /** @var array<string, list<array{0: string, 1: array<string, string>}>> one queue per "channel|group" */
    private array $queues = [];
    private bool $stopped = false;
    /** @var list<array{0: float, 1: string, 2: string, 3: array<string, string>}> scheduled retries: due (s), queue, body, headers */
    private array $delayed = [];

    public function provider(): string
    {
        return 'memory';
    }

    public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult
    {
        $this->published[] = ['channel' => $channel, 'body' => $body, 'headers' => $headers];
        foreach (array_keys($this->queues) as $k) {
            if (str_starts_with($k, $channel . '|')) {
                $this->queues[$k][] = [$body, $headers];
            }
        }
        return new PublishResult($id ?? Envelope::uuid(), $channel, 'memory', 'in process memory: lost when the process ends (tests only)');
    }

    /** Declares the group's queue (what a broker does when the consumer group is created). */
    public function declare(string $channel, string $group): void
    {
        $this->queues[$channel . '|' . $group] ??= [];
    }

    public function consume(array $subscriptions, callable $continue): void
    {
        foreach ($subscriptions as $s) {
            $this->declare($s->channel, $s->group);
        }
        while (!$this->stopped && $continue()) {
            $any = false;
            foreach ($this->delayed as $i => [$due, $k, $body, $headers]) {
                if ($due <= microtime(true)) {
                    unset($this->delayed[$i]);
                    $this->queues[$k][] = [$body, $headers];
                }
            }
            $this->delayed = array_values($this->delayed);
            foreach ($subscriptions as $s) {
                $k = $s->channel . '|' . $s->group;
                $m = array_shift($this->queues[$k]);
                if ($m === null) {
                    continue;
                }
                $any = true;
                [$body, $headers] = $m;
                ($s->onMessage)(new Delivery($s->channel, $body, $headers, function (): void {
                }, function () use ($k, $body, $headers): void {
                    $this->queues[$k][] = [$body, $headers];
                }, $s->retryTiers ? function (array $h, int $delayMs) use ($k, $body): void {
                    $this->delayed[] = [microtime(true) + $delayMs / 1000, $k, $body, $h];
                } : null));
            }
            if (!$any) {
                if (!$this->delayed) {
                    return; // the tests drain the queues; a broker would block here
                }
                usleep(10_000); // a scheduled retry is not due yet
            }
        }
    }

    public function stop(): void
    {
        $this->stopped = true;
    }

    public function health(): array
    {
        return ['up' => true, 'detail' => 'in-process memory transport'];
    }

    public function close(): void
    {
    }
}
