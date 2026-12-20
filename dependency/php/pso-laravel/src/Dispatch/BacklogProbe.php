<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/**
 * Consumer lag and dead-letter depth, read from the broker itself (never estimated from the runtime's own counters). The same semantics in
 * every PSO runtime:
 *
 *   lag      messages of the channel the consumer group has not received yet. Redis: XINFO GROUPS `lag` (null when Redis cannot tell);
 *            RabbitMQ: the ready messages of the group's queue; Kafka: end offset minus committed offset, summed over the partitions (a
 *            partition with no commit counts from its first retained offset)
 *   pending  delivered and not acknowledged yet: Redis only (XINFO GROUPS `pending`); null elsewhere
 *   depth    messages held in `<channel>.dlq`: Redis XLEN, RabbitMQ the ready messages of the dead-letter queue, Kafka end minus start
 *            offsets (0 when the stream / queue / topic does not exist yet)
 *
 * Each question uses its own connection with $timeout as the socket deadline (seconds), so a slow broker never blocks the consumer's
 * connection. A failure throws (DispatchException with a code, or the client's exception).
 */
interface BacklogProbe
{
    /** @return array{lag: ?int, pending: ?int} */
    public function consumerBacklog(string $channel, string $group, float $timeout): array;

    public function deadLetterDepth(string $deadLetterChannel, float $timeout): int;
}
