<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Predis\Client;
use Predis\Response\ServerException;
use Psr\Log\LoggerInterface;

/**
 * Redis Streams (never Pub/Sub), entry fields envelope / key / h:<header>, like every runtime: XADD with approximate MAXLEN, consumer groups,
 * XREADGROUP (blocking, in the worker), XACK only after processing, XAUTOCLAIM of entries left pending by a crashed consumer.
 */
final class RedisStreamsAdapter implements Adapter, DelayedRetry, BacklogProbe
{
    public const ACK = 'XADD acknowledged by Redis: in memory, durable only if the server persists (AOF) or replicates';
    /** delayed redelivery, the same scripts in every runtime: ZADD into the group's delay set + XACK of the delivery, atomically */
    private const SCHEDULE = "redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])\nreturn redis.call('XACK', KEYS[2], ARGV[3], ARGV[4])";
    /** the mover: due members of the delay set go to the group's retry stream exactly once (safe with several movers in parallel) */
    private const MOVE = <<<'LUA'
        local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
        local moved = 0
        for _, m in ipairs(due) do
          if redis.call('ZREM', KEYS[1], m) == 1 then
            local a = cjson.decode(m)
            local args = {KEYS[2], 'MAXLEN', '~', ARGV[3], '*'}
            for i = 2, #a do args[#args + 1] = a[i] end
            redis.call('XADD', unpack(args))
            moved = moved + 1
          end
        end
        return moved
        LUA;
    private ?Client $client = null;
    private bool $stopped = false;
    private bool $lossReported = false;
    private string $consumer;

    public function __construct(private readonly string $url, private readonly int $maxLength = 100_000, private readonly int $minIdleMs = 60_000, private readonly int $blockMs = 2000,
        private readonly ?LoggerInterface $log = null)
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

    private function deliver(Subscription $s, string $entryId, array $flat, ?string $stream = null): void
    {
        $stream ??= $s->channel;
        $f = self::fields($flat);
        $headers = [];
        foreach ($f as $k => $v) {
            if (str_starts_with($k, 'h:')) {
                $headers[substr($k, 2)] = $v;
            }
        }
        $d = new Delivery($s->channel, $f['envelope'] ?? '', $headers, fn () => $this->redis()->executeRaw(['XACK', $stream, $s->group, $entryId]), function (): void {
            // stays pending: reclaimed after min-idle (by this consumer or another one)
        }, $s->retryTiers ? function (array $h, int $delayMs) use ($s, $f, $stream, $entryId): void {
            $member = [Envelope::uuid(), 'envelope', $f['envelope'] ?? ''];
            if (isset($f['key'])) {
                array_push($member, 'key', $f['key']);
            }
            foreach ($h as $k => $v) {
                array_push($member, "h:{$k}", (string) $v);
            }
            $due = (int) floor(microtime(true) * 1000) + $delayMs;
            $r = $this->redis()->executeRaw(['EVAL', self::SCHEDULE, '2', RetryPolicy::redisDelayedKey($s->channel, $s->group), $stream, (string) $due,
                json_encode($member, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR), $s->group, $entryId], $error);
            if ($error) {
                throw new DispatchException('PSO_DISPATCH_RETRY_SCHEDULE', 'Redis refused the delayed retry');
            }
        } : null);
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
            if ($s->retryTiers) { // delayed redelivery: the group also reads its retry stream (always created: it is ours)
                $r = $this->redis()->executeRaw(['XGROUP', 'CREATE', RetryPolicy::redisRetryStream($s->channel, $s->group), $s->group, '0', 'MKSTREAM']);
                if (is_string($r) && !str_contains($r, 'OK') && !str_contains($r, 'BUSYGROUP')) {
                    throw new DispatchException('PSO_DISPATCH_SUBSCRIBE', 'cannot create the consumer group of the retry stream');
                }
            }
        }
        $delayed = array_values(array_filter($subscriptions, fn (Subscription $s) => (bool) $s->retryTiers));
        // the mover runs in this loop (PHP has no background thread): a short block keeps it at ~250 ms
        $block = $delayed ? min($this->blockMs, 250) : $this->blockMs;
        $lastClaim = 0.0;
        $lastMove = 0.0;
        while (!$this->stopped && $continue()) {
            if ($delayed && (microtime(true) - $lastMove) * 1000 >= 250) {
                $lastMove = microtime(true);
                $this->moveDue($delayed);
            }
            if ((microtime(true) - $lastClaim) * 1000 > max(500, $this->minIdleMs / 2)) {
                $lastClaim = microtime(true);
                foreach ($subscriptions as $s) {
                    foreach (self::streams($s) as $stream) {
                        $claimed = $this->redis()->executeRaw(['XAUTOCLAIM', $stream, $s->group, $this->consumer, (string) $this->minIdleMs, '0-0', 'COUNT', '10'], $error);
                        if ($error) {
                            $this->lost($s, $claimed);
                            continue;
                        }
                        foreach ((is_array($claimed) ? ($claimed[1] ?? []) : []) as [$entryId, $flat]) {
                            if (is_array($flat)) {
                                $this->deliver($s, (string) $entryId, $flat, $stream);
                            }
                        }
                    }
                }
            }
            $cmd = ['XREADGROUP', 'GROUP', '', $this->consumer, 'COUNT', '10', 'BLOCK', (string) $block, 'STREAMS'];
            foreach ($subscriptions as $s) {
                // one XREADGROUP per group (a group is part of the command)
                $cmd[2] = $s->group;
                $streams = self::streams($s);
                $res = $this->redis()->executeRaw(array_merge($cmd, $streams, array_fill(0, count($streams), '>')), $error);
                if ($error) {
                    $this->lost($s, $res);
                    continue;
                }
                foreach (is_array($res) ? $res : [] as [$stream, $entries]) {
                    foreach ($entries as [$entryId, $flat]) {
                        $this->deliver($s, (string) $entryId, $flat, (string) $stream);
                    }
                }
            }
        }
    }

    /**
     * A read that Redis refused. NOGROUP: it lost the group (it restarted without its data, failed over to an empty replica, or the stream was
     * deleted) and every read fails from then on, so the groups are created again from the start of the stream: what was published meanwhile is
     * still delivered. Anything else is retried after a pause.
     */
    private function lost(Subscription $s, mixed $refusal): void
    {
        if (!str_starts_with((string) $refusal, 'NOGROUP')) {
            usleep(500_000);
            return;
        }
        $created = false;
        foreach (self::streams($s) as $stream) {
            $r = $this->redis()->executeRaw(['XGROUP', 'CREATE', $stream, $s->group, '0', 'MKSTREAM'], $error);
            if (!$error) {
                $created = true;
            } elseif (!str_contains((string) $r, 'BUSYGROUP')) { // BUSYGROUP: another consumer of the group was faster
                if (!$this->lossReported) {
                    $this->lossReported = true;
                    $this->log?->error('the consumer group does not exist in Redis any more and cannot be created again yet; nothing is consumed until it is', ['channel' => $s->channel, 'group' => $s->group]);
                }
                usleep(500_000);
                return;
            }
        }
        $this->lossReported = false;
        if ($created) {
            $this->log?->warning('the consumer group did not exist in Redis any more and was created again: Redis lost its data or the stream was deleted, and events that were not consumed before that are lost', ['channel' => $s->channel, 'group' => $s->group]);
        }
    }

    /** @return list<string> the main stream, plus the group's retry stream when delayed redelivery is on */
    private static function streams(Subscription $s): array
    {
        return $s->retryTiers ? [$s->channel, RetryPolicy::redisRetryStream($s->channel, $s->group)] : [$s->channel];
    }

    /** @param list<Subscription> $subscriptions */
    private function moveDue(array $subscriptions): void
    {
        foreach ($subscriptions as $s) {
            try {
                do {
                    $n = $this->redis()->executeRaw(['EVAL', self::MOVE, '2', RetryPolicy::redisDelayedKey($s->channel, $s->group), RetryPolicy::redisRetryStream($s->channel, $s->group),
                        (string) (int) floor(microtime(true) * 1000), '100', (string) $this->maxLength], $error);
                } while (!$error && (int) $n >= 100);
            } catch (\Throwable) {
                // transient: the members stay in the delay set until the next pass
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
        $this->probeClient?->disconnect();
        $this->probeClient = null;
    }

    // ---- BacklogProbe (consumer lag / dead-letter depth): its own connection, $timeout as the socket deadline

    private ?Client $probeClient = null;
    private float $probeTimeout = 0.0;

    private function probe(float $timeout): Client
    {
        // half-second steps: Predis splits the socket timeout into seconds and microseconds (a fraction like 1.9997 s trips a PHP
        // deprecation in its stream factory), and the connection is reused from one sample to the next
        $timeout = max(0.5, round($timeout * 2) / 2);
        if ($this->probeClient === null || $this->probeTimeout !== $timeout) {
            $this->probeClient?->disconnect();
            $p = \Predis\Connection\Parameters::create($this->url)->toArray();
            $this->probeClient = new Client(['timeout' => $timeout, 'read_write_timeout' => $timeout] + $p, ['exceptions' => true]);
            $this->probeTimeout = $timeout;
        }
        return $this->probeClient;
    }

    /** @param list<mixed> $cmd */
    private function probeRaw(array $cmd, float $timeout): mixed
    {
        try {
            $r = $this->probe($timeout)->executeRaw($cmd, $error);
        } catch (\Throwable $e) {
            $this->probeClient?->disconnect(); // a timed-out reply may still arrive: never reuse that connection
            $this->probeClient = null;
            throw $e;
        }
        if ($error) {
            throw new DispatchException(str_contains(strtolower((string) $r), 'no such key') ? 'PSO_DISPATCH_GROUP_MISSING' : 'PSO_DISPATCH_PROBE', 'Redis refused the backlog question');
        }
        return $r;
    }

    /** XINFO GROUPS: `lag` (null when Redis cannot tell, e.g. after trimming) and `pending` of the group. */
    public function consumerBacklog(string $channel, string $group, float $timeout): array
    {
        foreach ((array) $this->probeRaw(['XINFO', 'GROUPS', $channel], $timeout) as $g) {
            $o = [];
            $g = array_values((array) $g);
            for ($i = 0; $i + 1 < count($g); $i += 2) {
                $o[(string) $g[$i]] = $g[$i + 1];
            }
            if ((string) ($o['name'] ?? '') === $group) {
                return ['lag' => isset($o['lag']) && $o['lag'] !== '' ? (int) $o['lag'] : null, 'pending' => (int) ($o['pending'] ?? 0)];
            }
        }
        throw new DispatchException('PSO_DISPATCH_GROUP_MISSING', 'the consumer group does not exist on the stream');
    }

    /** XLEN of the dead-letter stream (0 when nothing was ever dead-lettered: the stream does not exist yet). */
    public function deadLetterDepth(string $deadLetterChannel, float $timeout): int
    {
        return (int) $this->probeRaw(['XLEN', $deadLetterChannel], $timeout);
    }
}
