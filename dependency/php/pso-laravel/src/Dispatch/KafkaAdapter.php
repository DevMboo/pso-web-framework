<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use RdKafka\Conf;
use RdKafka\KafkaConsumer;
use RdKafka\Producer;

/**
 * Kafka (and Redpanda) with ext-rdkafka: topic = channel, key = the event key (ordering per key / partition only), producer acks=all with
 * idempotence, consumer groups from the earliest offset, offsets committed only AFTER the handler succeeded or the message was dead-lettered
 * (<channel>.dlq topic). php-rdkafka has no admin API: topics are created by the broker on first use (auto.create.topics.enable, the
 * default) or provisioned beforehand.
 */
final class KafkaAdapter implements Adapter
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
        $consumers = [];
        foreach ($byGroup as $group => $subs) {
            $c = $this->conf();
            $c->set('group.id', (string) $group);
            $c->set('enable.auto.commit', 'false');
            $c->set('auto.offset.reset', 'earliest');
            $c->set('session.timeout.ms', '15000');
            $kc = new KafkaConsumer($c);
            $kc->subscribe(array_keys($subs));
            $consumers[] = [$kc, $subs];
        }
        while (!$this->stopped && $continue()) {
            foreach ($consumers as [$kc, $subs]) {
                $m = $kc->consume(500);
                if ($m->err === RD_KAFKA_RESP_ERR__PARTITION_EOF || $m->err === RD_KAFKA_RESP_ERR__TIMED_OUT || $m->err === RD_KAFKA_RESP_ERR_UNKNOWN_TOPIC_OR_PART) {
                    continue;
                }
                if ($m->err !== RD_KAFKA_RESP_ERR_NO_ERROR || !isset($subs[$m->topic_name])) {
                    continue;
                }
                $s = $subs[$m->topic_name];
                $acked = false;
                // the partition never moves past an unprocessed message: an unacknowledged one is handled again (after a pause)
                while (!$acked && !$this->stopped) {
                    $d = new Delivery($s->channel, (string) $m->payload, array_map('strval', $m->headers ?? []), function () use ($kc, $m, &$acked): void {
                        $kc->commit($m);
                        $acked = true;
                    }, function (): void {
                    });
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
        }
        foreach ($consumers as [$kc]) {
            $kc->close();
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
    }
}
