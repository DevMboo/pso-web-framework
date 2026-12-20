package com.pso.dispatch;

import java.util.Map;

/**
 * The stable contract between the runtime and a transport. Adapters never retry business failures: the runtime owns retry policy.
 * A transport states what it can and cannot do through {@link Capabilities}.
 */
public interface DispatchAdapter {

    /** What a transport guarantees. {@code publishAck} is the strongest statement made when publish returns. */
    record Capabilities(String provider, String publishAck, String ordering, boolean lag) {
    }

    /** A message handed to the runtime; it stays unacknowledged (redelivered after a crash) until ack() or nack(). */
    interface Delivery {
        String channel();

        byte[] body();

        Map<String, String> headers();

        void ack();

        /** give the message back for redelivery */
        void nack();

        /**
         * Delayed mode ({@link DelayedRetry}): hands the same body, with {@code headers} (the retry headers), to the broker's delay
         * topology of {@code delayMillis} (a tier of the subscription) and, only after the broker accepted it, acknowledges this
         * delivery. Throws when it could not be scheduled: the delivery is then still unacknowledged.
         */
        default void retryLater(long delayMillis, Map<String, String> headers) {
            throw new DispatchException("PSO_DISPATCH_RETRY_MODE", "this transport cannot schedule a delayed redelivery");
        }
    }

    @FunctionalInterface
    interface MessageHandler {
        void onMessage(Delivery delivery) throws Exception;
    }

    /**
     * @param retryTiers delayed mode: the distinct retry delays (ms, ascending) whose topology the adapter declares at subscribe; empty
     *                   in inline mode
     */
    record Subscription(String channel, String group, int concurrency, int batchSize, MessageHandler handler, java.util.List<Long> retryTiers) {
        public Subscription {
            retryTiers = retryTiers == null ? java.util.List.of() : java.util.List.copyOf(retryTiers);
        }

        public Subscription(String channel, String group, int concurrency, int batchSize, MessageHandler handler) {
            this(channel, group, concurrency, batchSize, handler, java.util.List.of());
        }
    }

    interface SubscriptionHandle {
        /** stop fetching, wait (bounded) for messages in flight, release the consumer */
        void stop(long timeoutMillis);
    }

    record PublishOptions(String key, long timeoutMillis, Map<String, String> headers) {
        public static PublishOptions none() {
            return new PublishOptions(null, 0, Map.of());
        }
    }

    record PublishResult(String id, String channel, String provider, String position, String acknowledgement) {
    }

    record Health(boolean up, String detail) {
    }

    Capabilities capabilities();

    /** Whether {@link Delivery#retryLater} is implemented (broker-side delayed redelivery); the runtime refuses delayed mode otherwise. */
    default boolean delayedRetry() {
        return false;
    }

    void connect();

    PublishResult publish(String channel, Envelope envelope, PublishOptions options);

    /** publishes raw bytes (dead letters may hold messages that are not valid envelopes) */
    PublishResult publishRaw(String channel, byte[] body, PublishOptions options);

    SubscriptionHandle subscribe(Subscription subscription);

    Health health();

    void close();
}
