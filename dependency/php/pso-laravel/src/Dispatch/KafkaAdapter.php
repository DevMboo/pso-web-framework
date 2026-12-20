<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use RdKafka\Conf;
use RdKafka\KafkaConsumer;
use RdKafka\Message;
use RdKafka\Producer;
use RdKafka\TopicPartition;

/**
 * Kafka (and Redpanda) with ext-rdkafka: topic = channel, key = the event key (ordering per key / partition only), producer acks=all with
 * idempotence, consumer groups from the earliest offset, offsets committed only AFTER the handler succeeded or the message was dead-lettered
 * (<channel>.dlq topic). php-rdkafka has no admin API: topics are created by the broker on first use (auto.create.topics.enable, the
 * default) or provisioned beforehand.
 */
final class KafkaAdapter implements Adapter, DelayedRetry, BacklogProbe
{
    public const ACK = 'acks=all: acknowledged by all in-sync replicas (durability depends on min.insync.replicas)';
    private ?Producer $producer = null;
    private bool $stopped = false;

    /** @param list<string> $brokers */
    public function __construct(private readonly array $brokers, private readonly string $clientId, private readonly bool $ssl = false)
    {
        if (!extension_loaded('rdkafka')) {
            throw new DispatchException('PSO_DISPATCH_PROVIDER', 'PSO_DISPATCH_PROVIDER=kafka needs the rdkafka PHP extension (the PSO image installs it)');
        }
    }

    public function provider(): string
    {
        return 'kafka';
    }

    private function conf(): Conf
    {
        $c = new Conf();
        $c->set('bootstrap.servers', implode(',', $this->brokers));
        $c->set('client.id', $this->clientId);
        $c->set('security.protocol', $this->ssl ? 'ssl' : 'plaintext');
        return $c;
    }

    private function producer(): Producer
    {
        if ($this->producer === null) {
            $c = $this->conf();
            $c->set('acks', 'all');
            $c->set('enable.idempotence', 'true');
            $c->set('message.timeout.ms', '30000');
            $this->producer = new Producer($c);
        }
        return $this->producer;
    }

    public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult
    {
        $p = $this->producer();
        $topic = $p->newTopic($channel);
        $topic->producev(RD_KAFKA_PARTITION_UA, 0, $body, $key, $headers);
        $p->poll(0);
        $r = $p->flush(30000);
        if ($r !== RD_KAFKA_RESP_ERR_NO_ERROR) {
            throw new DispatchException('PSO_DISPATCH_PUBLISH_FAILED', "publish to {$channel} was not acknowledged (" . rd_kafka_err2str($r) . ')');
        }
        return new PublishResult($id ?? bin2hex(random_bytes(8)), $channel, 'kafka', self::ACK);
    }

    public function consume(array $subscriptions, callable $continue): void
    {
        $byGroup = [];
        foreach ($subscriptions as $s) {
            $byGroup[$s->group][$s->channel] = $s;
        }
        /** @var list<array{0: KafkaConsumer, 1: array<string, Subscription>, 2: bool}> $consumers consumer, topic => subscription, retry consumer */
        $consumers = [];
        /** @var array<string, array{0: float, 1: int, 2: Message}> $held delayed redelivery: the not-yet-due record of a paused partition */
        $held = [];
        foreach ($byGroup as $group => $subs) {
            $kc = new KafkaConsumer($this->consumerConf((string) $group));
            $kc->subscribe(array_keys($subs));
            $consumers[] = [$kc, $subs, false];
            $retryTopics = [];
            foreach ($subs as $s) {
                foreach ($s->retryTiers as $ms) {
                    $retryTopics[RetryPolicy::kafkaRetryTopic($s->channel, $s->group, $ms)] = $s;
                }
            }
            if ($retryTopics) {
                foreach (array_keys($retryTopics) as $t) {
                    // no admin API: a metadata request for the tier topic makes the broker create it now (auto.create.topics.enable), not
                    // on the first scheduled retry
                    try {
                        $this->producer()->getMetadata(false, $this->producer()->newTopic($t), 10_000);
                    } catch (\Throwable) {
                        // created on first use, or provisioned beforehand
                    }
                }
                // delayed redelivery: the group's tier topics, consumer group "<group>.retry"; a revoked partition forgets its held record
                // (the new owner reads it again from the committed offset)
                $index = count($consumers);
                $c = $this->consumerConf(RetryPolicy::kafkaRetryGroup((string) $group));
                $c->set('allow.auto.create.topics', 'true');
                $c->setRebalanceCb(function (KafkaConsumer $kc, int $err, ?array $partitions = null) use (&$held, $index): void {
                    if ($err === RD_KAFKA_RESP_ERR__ASSIGN_PARTITIONS) {
                        $kc->assign($partitions);
                        return;
                    }
                    foreach (array_keys($held) as $k) {
                        if (str_starts_with($k, "{$index}|")) {
                            unset($held[$k]);
                        }
                    }
                    $kc->assign(null);
                });
                $rc = new KafkaConsumer($c);
                $rc->subscribe(array_keys($retryTopics));
                $consumers[] = [$rc, $retryTopics, true];
            }
        }
        while (!$this->stopped && $continue()) {
            foreach ($held as $k => [$due, $i, $m]) {
                if ($due > microtime(true) || $this->stopped) {
                    continue;
                }
                unset($held[$k]);
                [$kc, $map] = $consumers[$i];
                $this->handle($kc, $map[$m->topic_name], $m);
                // resumes fetching after the record just handled (librdkafka resumes from the application's position)
                $kc->resumePartitions([new TopicPartition($m->topic_name, $m->partition)]);
            }
            foreach ($consumers as $i => [$kc, $map, $retry]) {
                $m = $kc->consume($held ? 100 : 500);
                if ($m->err === RD_KAFKA_RESP_ERR__PARTITION_EOF || $m->err === RD_KAFKA_RESP_ERR__TIMED_OUT || $m->err === RD_KAFKA_RESP_ERR_UNKNOWN_TOPIC_OR_PART) {
                    continue;
                }
                if ($m->err !== RD_KAFKA_RESP_ERR_NO_ERROR || !isset($map[$m->topic_name])) {
                    continue;
                }
                if ($retry) {
                    $due = (int) ($m->headers[RetryPolicy::DUE_HEADER] ?? 0) / 1000;
                    if ($due > microtime(true)) {
                        // a tier topic holds one delay only, so a partition is ordered by due time: pause it and keep this record until it is
                        // due (php-rdkafka's KafkaConsumer has no seek: the record is held in memory, its offset stays uncommitted)
                        $kc->pausePartitions([new TopicPartition($m->topic_name, $m->partition)]);
                        $held["{$i}|{$m->topic_name}|{$m->partition}"] = [$due, $i, $m];
                        continue;
                    }
                }
                $this->handle($kc, $map[$m->topic_name], $m);
            }
        }
        foreach ($consumers as [$kc]) {
            $kc->close();
        }
    }

    private function consumerConf(string $group): Conf
    {
        $c = $this->conf();
        $c->set('group.id', $group);
        $c->set('enable.auto.commit', 'false');
        $c->set('auto.offset.reset', 'earliest');
        $c->set('session.timeout.ms', '15000');
        return $c;
    }

    private function handle(KafkaConsumer $kc, Subscription $s, Message $m): void
    {
        $acked = false;
        // the partition never moves past an unprocessed message: an unacknowledged one is handled again (after a pause)
        while (!$acked && !$this->stopped) {
            $d = new Delivery($s->channel, (string) $m->payload, array_map('strval', $m->headers ?? []), function () use ($kc, $m, &$acked): void {
                $kc->commit($m);
                $acked = true;
            }, function (): void {
            }, $s->retryTiers ? function (array $h, int $delayMs) use ($kc, $m, $s, &$acked): void {
                // the scheduled copy (same key and body, acks=all) first, then the original offset is committed
                $this->publishRaw(RetryPolicy::kafkaRetryTopic($s->channel, $s->group, $delayMs), (string) $m->payload, $m->key, $h, null, null);
                $kc->commit($m);
                $acked = true;
            } : null);
            try {
                ($s->onMessage)($d);
            } catch (\Throwable) {
                // not acknowledged
            }
            if (!$acked) {
                sleep(1);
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
            $this->producer()->getMetadata(true, null, 5000);
            return ['up' => true, 'detail' => 'metadata answered'];
        } catch (\Throwable) {
            return ['up' => false, 'detail' => 'metadata failed'];
        }
    }

    public function close(): void
    {
        $this->producer?->flush(5000);
        $this->producer = null;
        foreach ($this->probes as $kc) {
            try {
                $kc->close();
            } catch (\Throwable) {
                // closing
            }
        }
        $this->probes = [];
    }

    // ---- BacklogProbe (consumer lag / dead-letter depth): a client per group that never subscribes (it does not join the group), every
    // broker request bounded by what is left of $timeout

    /** @var array<string, KafkaConsumer> */
    private array $probes = [];

    private function probe(string $group): KafkaConsumer
    {
        if (!isset($this->probes[$group])) {
            $c = $this->conf();
            $c->set('group.id', $group);
            $c->set('enable.auto.commit', 'false');
            $c->set('allow.auto.create.topics', 'false');
            $this->probes[$group] = new KafkaConsumer($c);
        }
        return $this->probes[$group];
    }

    private static function left(float $deadline): int
    {
        $ms = (int) (($deadline - microtime(true)) * 1000);
        if ($ms <= 0) {
            throw new DispatchException('timeout', 'the broker did not answer in time');
        }
        return $ms;
    }

    /** @return list<int> the partitions of $topic, [] when the topic does not exist */
    private function partitions(KafkaConsumer $kc, string $topic, float $deadline): array
    {
        $md = $kc->getMetadata(false, $kc->newTopic($topic), self::left($deadline));
        $out = [];
        foreach ($md->getTopics() as $t) {
            if ($t->getTopic() !== $topic || $t->getErr() !== RD_KAFKA_RESP_ERR_NO_ERROR) {
                continue;
            }
            foreach ($t->getPartitions() as $p) {
                $out[] = $p->getId();
            }
        }
        return $out;
    }

    /** sum over the partitions of (end offset - committed offset); a partition without a commit counts from its first retained offset */
    public function consumerBacklog(string $channel, string $group, float $timeout): array
    {
        $deadline = microtime(true) + $timeout;
        $kc = $this->probe($group);
        $parts = $this->partitions($kc, $channel, $deadline);
        if ($parts === []) {
            throw new DispatchException('PSO_DISPATCH_TOPIC_MISSING', 'the topic does not exist');
        }
        $committed = [];
        foreach ($kc->getCommittedOffsets(array_map(fn (int $p) => new TopicPartition($channel, $p), $parts), self::left($deadline)) as $tp) {
            $committed[$tp->getPartition()] = $tp->getOffset();
        }
        $lag = 0;
        foreach ($parts as $p) {
            $low = $high = 0;
            $kc->queryWatermarkOffsets($channel, $p, $low, $high, self::left($deadline));
            $from = ($committed[$p] ?? -1) >= 0 ? max($committed[$p], $low) : $low;
            $lag += max(0, $high - $from);
        }
        return ['lag' => $lag, 'pending' => null];
    }

    /** sum of (end - start) offsets of the dead-letter topic: the records still retained (0 when the topic does not exist) */
    public function deadLetterDepth(string $deadLetterChannel, float $timeout): int
    {
        $deadline = microtime(true) + $timeout;
        $kc = $this->probe($this->probes === [] ? $this->clientId . '.backlog' : array_key_first($this->probes));
        $depth = 0;
        foreach ($this->partitions($kc, $deadLetterChannel, $deadline) as $p) {
            $low = $high = 0;
            $kc->queryWatermarkOffsets($deadLetterChannel, $p, $low, $high, self::left($deadline));
            $depth += max(0, $high - $low);
        }
        return $depth;
    }
}
