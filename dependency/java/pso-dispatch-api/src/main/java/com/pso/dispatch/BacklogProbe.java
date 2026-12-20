package com.pso.dispatch;

/**
 * Consumer lag and dead-letter depth, read from the broker itself (never estimated from the runtime's own counters). An adapter that can
 * answer implements this interface next to {@link DispatchAdapter}; {@link BacklogSampler} asks it in the background, never on the message
 * path. The same semantics as the Node runtime (packages/dispatch/src/backlog.ts):
 *
 * <ul>
 *   <li>lag: messages of the channel the consumer group has not received yet. Redis: XINFO GROUPS {@code lag} (null when Redis cannot
 *       tell); RabbitMQ: the ready messages of the group's queue; Kafka: end offset minus committed offset summed over the partitions (a
 *       partition without a commit counts from its first retained offset).</li>
 *   <li>pending: delivered to a consumer and not acknowledged yet: Redis only (XINFO GROUPS {@code pending}); null elsewhere.</li>
 *   <li>depth: messages held in {@code <channel>.dlq}: Redis XLEN, RabbitMQ the ready messages of the dead-letter queue, Kafka end minus
 *       start offsets. 0 when the dead-letter channel does not exist yet (nothing was ever dead-lettered).</li>
 * </ul>
 *
 * A question that cannot be answered throws (a {@link DispatchException} with a stable code where possible); it is never answered 0.
 */
public interface BacklogProbe {

    /** @param lag null when the broker cannot tell; @param pending null when the transport has no such notion */
    record Backlog(Long lag, Long pending) {
    }

    Backlog consumerBacklog(String channel, String group) throws Exception;

    long deadLetterDepth(String deadLetterChannel) throws Exception;
}
