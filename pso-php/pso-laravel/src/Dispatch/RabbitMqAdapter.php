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
final class RabbitMqAdapter implements Adapter
{
    public const ACK = 'publisher confirm for a persistent message routed to a durable queue';
    private ?AMQPStreamConnection $conn = null;
    private ?AMQPChannel $pub = null;
    /** @var array<string, true> */
    private array $declared = [];
    private bool $stopped = false;
    private bool $returned = false;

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
            $this->declareDlq("{$s->channel}.dlq");
            $ch->basic_consume($queue, '', false, false, false, false, function (AMQPMessage $m) use ($s): void {
                $props = $m->has('application_headers') ? $m->get('application_headers')->getNativeData() : [];
                $headers = array_map(fn ($v) => is_scalar($v) ? (string) $v : '', $props);
                $d = new Delivery($s->channel, $m->getBody(), $headers, fn () => $m->ack(), function () use ($m): void {
                    sleep(1); // never an immediate requeue loop
                    $m->nack(true);
                });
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
    }
}
