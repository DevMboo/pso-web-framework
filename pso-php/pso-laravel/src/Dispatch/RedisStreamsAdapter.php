<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Predis\Client;
use Predis\Response\ServerException;

/**
 * Redis Streams (never Pub/Sub), entry fields envelope / key / h:<header>, like every runtime: XADD with approximate MAXLEN, consumer groups,
 * XREADGROUP (blocking, in the worker), XACK only after processing, XAUTOCLAIM of entries left pending by a crashed consumer.
 */
final class RedisStreamsAdapter implements Adapter
{
    public const ACK = 'XADD acknowledged by Redis: in memory, durable only if the server persists (AOF) or replicates';
    private ?Client $client = null;
    private bool $stopped = false;
    private string $consumer;

    public function __construct(private readonly string $url, private readonly int $maxLength = 100_000, private readonly int $minIdleMs = 60_000, private readonly int $blockMs = 2000)
    {
        $this->consumer = 'c-' . getmypid() . '-' . bin2hex(random_bytes(4));
    }

    public function provider(): string
    {
        return 'redis';
    }

    public static function connect(string $url): Client
    {
        try {
            $c = new Client($url, ['exceptions' => true]);
            $c->connect();
            return $c;
        } catch (\Throwable $e) {
            throw new DispatchException('PSO_DISPATCH_CONNECT', 'cannot connect to Redis (' . (new \ReflectionClass($e))->getShortName() . ')', $e);
        }
    }

    private function redis(): Client
    {
        return $this->client ??= self::connect($this->url);
    }

    public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult
    {
        $cmd = ['XADD', $channel, 'MAXLEN', '~', (string) $this->maxLength, '*', 'envelope', $body];
        if ($key !== null) {
            array_push($cmd, 'key', $key);
        }
        foreach ($headers as $k => $v) {
            array_push($cmd, "h:{$k}", $v);
        }
        $pos = (string) $this->redis()->executeRaw($cmd);
        return new PublishResult($id ?? $pos, $channel, 'redis', self::ACK, $pos);
    }

    /** @param list<string> $flat */
    private static function fields(array $flat): array
    {
        $o = [];
        for ($i = 0; $i + 1 < count($flat); $i += 2) {
            $o[(string) $flat[$i]] = (string) $flat[$i + 1];
        }
        return $o;
    }

    private function deliver(Subscription $s, string $entryId, array $flat): void
    {
        $f = self::fields($flat);
        $headers = [];
        foreach ($f as $k => $v) {
            if (str_starts_with($k, 'h:')) {
                $headers[substr($k, 2)] = $v;
            }
        }
        $d = new Delivery($s->channel, $f['envelope'] ?? '', $headers, fn () => $this->redis()->executeRaw(['XACK', $s->channel, $s->group, $entryId]), function (): void {
            // stays pending: reclaimed after min-idle (by this consumer or another one)
        });
        try {
            ($s->onMessage)($d);
        } catch (\Throwable) {
            // not acknowledged: the entry stays pending
        }
    }

    public function consume(array $subscriptions, callable $continue): void
    {
        foreach ($subscriptions as $s) {
            $r = $this->redis()->executeRaw(['XGROUP', 'CREATE', $s->channel, $s->group, '0', 'MKSTREAM']);
            if (is_string($r) && !str_contains($r, 'OK') && !str_contains($r, 'BUSYGROUP')) {
                throw new DispatchException('PSO_DISPATCH_SUBSCRIBE', 'cannot create consumer group');
            }
        }
        $lastClaim = 0.0;
        while (!$this->stopped && $continue()) {
            if ((microtime(true) - $lastClaim) * 1000 > max(500, $this->minIdleMs / 2)) {
                $lastClaim = microtime(true);
                foreach ($subscriptions as $s) {
                    $claimed = $this->redis()->executeRaw(['XAUTOCLAIM', $s->channel, $s->group, $this->consumer, (string) $this->minIdleMs, '0-0', 'COUNT', '10']);
                    foreach ((is_array($claimed) ? ($claimed[1] ?? []) : []) as [$entryId, $flat]) {
                        if (is_array($flat)) {
                            $this->deliver($s, (string) $entryId, $flat);
                        }
                    }
                }
            }
            $cmd = ['XREADGROUP', 'GROUP', '', $this->consumer, 'COUNT', '10', 'BLOCK', (string) $this->blockMs, 'STREAMS'];
            foreach ($subscriptions as $s) {
                // one XREADGROUP per group (a group is part of the command)
                $cmd[2] = $s->group;
                $res = $this->redis()->executeRaw(array_merge($cmd, [$s->channel, '>']));
                foreach (is_array($res) ? $res : [] as [, $entries]) {
                    foreach ($entries as [$entryId, $flat]) {
                        $this->deliver($s, (string) $entryId, $flat);
                    }
                }
            }
        }
    }

    public function stop(): void
    {
        $this->stopped = true;
    }

    public function health(): array
    {
        try {
            $this->redis()->ping();
            return ['up' => true, 'detail' => 'PING answered'];
        } catch (\Throwable $e) {
            return ['up' => false, 'detail' => 'PING failed'];
        }
    }

    public function close(): void
    {
        $this->client?->disconnect();
        $this->client = null;
    }
}
