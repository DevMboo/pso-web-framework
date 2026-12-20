<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use PhpAmqpLib\Channel\AMQPChannel;
use PhpAmqpLib\Connection\AMQPStreamConnection;
use PhpAmqpLib\Exception\AMQPTimeoutException;
use PhpAmqpLib\Message\AMQPMessage;
use PhpAmqpLib\Wire\AMQPTable;

/**
 * RabbitMQ, topology-identical to every runtime: durable topic exchange pso.<channel> (routing key = event type), one durable queue
 * pso.<channel>.<group> per group bound with #, persistent messages with publisher confirms and mandatory (an event no queue is bound to
 * yet is refused), manual acknowledgements, a durable <channel>.dlq exchange and queue; a failed message goes back after a pause.
 */
final class RabbitMqAdapter implements Adapter, DelayedRetry, BacklogProbe
{
    public const ACK = 'publisher confirm for a persistent message routed to a durable queue';
    private ?AMQPStreamConnection $conn = null;
    private ?AMQPChannel $pub = null;
    /** @var array<string, true> */
    private array $declared = [];
    private bool $stopped = false;
    private bool $returned = false;
    private bool $nacked = false;

    public function __construct(private readonly string $url, private readonly string $exchangePrefix = 'pso.')
    {
    }

    public function provider(): string
    {
        return 'rabbitmq';
    }

    private function ex(string $channel): string
    {
        return $this->exchangePrefix . $channel;
    }

    private function connection(): AMQPStreamConnection
    {
        if ($this->conn === null) {
            $u = parse_url($this->url);
            if ($u === false || !isset($u['host'])) {
                throw new DispatchException('PSO_DISPATCH_CONNECT', 'cannot connect to RabbitMQ (invalid URL)');
            }
            try {
                $vhost = isset($u['path']) && $u['path'] !== '/' && $u['path'] !== '' ? rawurldecode(substr($u['path'], 1)) : '/';
                $this->conn = new AMQPStreamConnection($u['host'], $u['port'] ?? 5672, rawurldecode($u['user'] ?? 'guest'), rawurldecode($u['pass'] ?? 'guest'), $vhost, false, 'AMQPLAIN', null, 'en_US', 10.0, 10.0, null, true, 15);
            } catch (\Throwable $e) {
                throw new DispatchException('PSO_DISPATCH_CONNECT', 'cannot connect to RabbitMQ (' . (new \ReflectionClass($e))->getShortName() . ')', $e);
            }
        }
        return $this->conn;
    }

    private function publisher(): AMQPChannel
    {
        if ($this->pub === null) {
            $this->pub = $this->connection()->channel();
            $this->pub->confirm_select();
            $this->pub->set_return_listener(function (): void {
                $this->returned = true;
            });
            $this->pub->set_nack_handler(function (): void {
                $this->nacked = true;
            });
        }
        return $this->pub;
    }

    private function declareExchange(AMQPChannel $ch, string $channel): void
    {
        $ch->exchange_declare($this->ex($channel), 'topic', false, true, false);
    }

    private function declareDlq(string $channel): void
    {
        if (isset($this->declared[$channel])) {
            return;
        }
        $ch = $this->publisher();
        $this->declareExchange($ch, $channel);
        $ch->queue_declare($this->ex($channel), false, true, false, false);
        $ch->queue_bind($this->ex($channel), $this->ex($channel), '#');
        $this->declared[$channel] = true;
    }

    public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult
    {
        $ch = $this->publisher();
        if (str_ends_with($channel, '.dlq')) {
            $this->declareDlq($channel);
        }
        $this->declareExchange($ch, $channel);
        $messageId = $id ?? 'raw-' . bin2hex(random_bytes(8));
        $msg = new AMQPMessage($body, ['content_type' => 'application/json', 'delivery_mode' => AMQPMessage::DELIVERY_MODE_PERSISTENT, 'message_id' => $messageId,
            'application_headers' => new AMQPTable($headers)]);
        $this->returned = false;
        $ch->basic_publish($msg, $this->ex($channel), $routingKey ?? 'dead', true);
        $ch->wait_for_pending_acks_returns(15.0);
        if ($this->returned) {
            throw new DispatchException('PSO_DISPATCH_UNROUTABLE', "no queue is bound to \"{$channel}\" yet (no consumer group has declared its queue): the message was not accepted");
        }
        return new PublishResult($id ?? $messageId, $channel, 'rabbitmq', self::ACK);
    }

    public function consume(array $subscriptions, callable $continue): void
    {
        $ch = $this->connection()->channel();
        $ch->basic_qos(0, 1, false);
        foreach ($subscriptions as $s) {
            $this->declareExchange($ch, $s->channel);
            $queue = "{$this->ex($s->channel)}.{$s->group}";
            $ch->queue_declare($queue, false, true, false, false);
            $ch->queue_bind($queue, $this->ex($s->channel), '#');
            foreach ($s->retryTiers as $ms) { // delayed redelivery: a TTL queue per tier dead-letters into this group's queue only (no plugin)
                $ch->queue_declare(RetryPolicy::rabbitmqRetryQueue($this->exchangePrefix, $s->channel, $s->group, $ms), false, true, false, false, false,
                    new AMQPTable(['x-message-ttl' => (int) $ms, 'x-dead-letter-exchange' => '', 'x-dead-letter-routing-key' => $queue]));
            }
            $this->declareDlq("{$s->channel}.dlq");
            $ch->basic_consume($queue, '', false, false, false, false, function (AMQPMessage $m) use ($s): void {
                $props = $m->has('application_headers') ? $m->get('application_headers')->getNativeData() : [];
                $headers = array_map(fn ($v) => is_scalar($v) ? (string) $v : '', $props);
                $d = new Delivery($s->channel, $m->getBody(), $headers, fn () => $m->ack(), function () use ($m): void {
                    sleep(1); // never an immediate requeue loop
                    $m->nack(true);
                }, $s->retryTiers ? function (array $h, int $delayMs) use ($m, $s): void {
                    $this->scheduleRetry($m, RetryPolicy::rabbitmqRetryQueue($this->exchangePrefix, $s->channel, $s->group, $delayMs), $h);
                } : null);
                try {
                    ($s->onMessage)($d);
                } catch (\Throwable) {
                    ($d->nack)();
                }
            });
        }
        while (!$this->stopped && $continue() && $ch->is_consuming()) {
            try {
                $ch->wait(null, false, 1.0);
            } catch (AMQPTimeoutException) {
                // poll: lets $continue (the outbox relay, signals) run
            }
        }
        $ch->close();
    }

    /** @param array<string, string> $headers */
    private function scheduleRetry(AMQPMessage $m, string $retryQueue, array $headers): void
    {
        $pub = $this->publisher();
        $props = ['content_type' => $m->has('content_type') ? $m->get('content_type') : 'application/json', 'delivery_mode' => AMQPMessage::DELIVERY_MODE_PERSISTENT,
            'application_headers' => new AMQPTable($headers)];
        if ($m->has('message_id')) {
            $props['message_id'] = $m->get('message_id');
        }
        $this->returned = false;
        $this->nacked = false;
        $pub->basic_publish(new AMQPMessage($m->getBody(), $props), '', $retryQueue, true);
        $pub->wait_for_pending_acks_returns(15.0);
        if ($this->returned || $this->nacked) {
            throw new DispatchException('PSO_DISPATCH_UNROUTABLE', "the retry queue {$retryQueue} is not declared");
        }
        $m->ack(); // only after the broker confirmed the scheduled copy
    }

    public function stop(): void
    {
        $this->stopped = true;
    }

    public function health(): array
    {
        return $this->conn !== null && $this->conn->isConnected() ? ['up' => true, 'detail' => 'connection open'] : ['up' => false, 'detail' => $this->conn === null ? 'not connected' : 'connection lost'];
    }

    public function close(): void
    {
        try {
            $this->pub?->close();
            $this->conn?->close();
        } catch (\Throwable) {
            // closing
        }
        $this->pub = null;
        $this->conn = null;
        $this->closeProbe();
    }

    // ---- BacklogProbe (consumer lag / dead-letter depth): a dedicated connection, one channel per question (a failed passive declare
    // closes its channel), $timeout as the socket and RPC deadline

    private ?AMQPStreamConnection $probeConn = null;
    private float $probeTimeout = 0.0;

    private function closeProbe(): void
    {
        try {
            $this->probeConn?->close();
        } catch (\Throwable) {
            // closing
        }
        $this->probeConn = null;
    }

    /** the ready messages of $queue (passive declare), or null when the queue does not exist */
    private function readyCount(string $queue, float $timeout): ?int
    {
        if ($this->probeConn === null || $this->probeTimeout !== $timeout || !$this->probeConn->isConnected()) {
            $this->closeProbe();
            $u = parse_url($this->url);
            if ($u === false || !isset($u['host'])) {
                throw new DispatchException('PSO_DISPATCH_CONNECT', 'cannot connect to RabbitMQ (invalid URL)');
            }
            $vhost = isset($u['path']) && $u['path'] !== '/' && $u['path'] !== '' ? rawurldecode(substr($u['path'], 1)) : '/';
            $this->probeConn = new AMQPStreamConnection($u['host'], $u['port'] ?? 5672, rawurldecode($u['user'] ?? 'guest'), rawurldecode($u['pass'] ?? 'guest'), $vhost, false, 'AMQPLAIN', null, 'en_US',
                $timeout, $timeout, null, false, 0, $timeout);
            $this->probeTimeout = $timeout;
        }
        try {
            $ch = $this->probeConn->channel();
        } catch (\Throwable $e) {
            $this->closeProbe();
            throw $e;
        }
        try {
            [, $ready] = $ch->queue_declare($queue, true, true, false, false) ?? [null, null];
            $ch->close();
            return (int) $ready;
        } catch (\PhpAmqpLib\Exception\AMQPProtocolChannelException $e) {
            if ($e->getCode() === 404) {
                return null; // the broker closed the channel: the next question opens another one
            }
            $this->closeProbe();
            throw $e;
        } catch (\Throwable $e) {
            $this->closeProbe(); // a timed-out reply may still arrive: never reuse that connection
            throw $e;
        }
    }

    /** the ready messages of the group's queue <prefix><channel>.<group> (pending is RabbitMQ's unacked count: not reported) */
    public function consumerBacklog(string $channel, string $group, float $timeout): array
    {
        $n = $this->readyCount("{$this->ex($channel)}.{$group}", $timeout);
        if ($n === null) {
            throw new DispatchException('PSO_DISPATCH_GROUP_MISSING', 'the queue of the consumer group does not exist');
        }
        return ['lag' => $n, 'pending' => null];
    }

    /** the ready messages of the dead-letter queue <prefix><channel>.dlq (0 when it does not exist yet) */
    public function deadLetterDepth(string $deadLetterChannel, float $timeout): int
    {
        return $this->readyCount($this->ex($deadLetterChannel), $timeout) ?? 0;
    }
}
