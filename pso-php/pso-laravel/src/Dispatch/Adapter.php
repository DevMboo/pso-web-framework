<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/** A broker transport (Redis Streams, RabbitMQ, Kafka): the same topology and headers in every runtime. PHP consumes in a worker loop. */
interface Adapter
{
    public function provider(): string;

    /** @param array<string, string> $headers */
    public function publishRaw(string $channel, string $body, ?string $key, array $headers, ?string $id, ?string $routingKey): PublishResult;

    /**
     * Delivers messages of $subscriptions to their handlers until $continue returns false (it runs between polls).
     *
     * @param list<Subscription> $subscriptions
     * @param callable(): bool $continue
     */
    public function consume(array $subscriptions, callable $continue): void;

    public function stop(): void;

    /** @return array{up: bool, detail: string} */
    public function health(): array;

    public function close(): void;
}
