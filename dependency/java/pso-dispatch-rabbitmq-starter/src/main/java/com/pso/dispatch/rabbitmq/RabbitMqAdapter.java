package com.pso.dispatch.rabbitmq;

import com.pso.dispatch.BrokerUnavailableException;
import com.pso.dispatch.Deadline;
import com.pso.dispatch.DelayedRetry;
import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.DispatchException;
import com.pso.dispatch.Envelope;
import com.rabbitmq.client.AMQP;
import com.rabbitmq.client.BuiltinExchangeType;
import com.rabbitmq.client.Channel;
import com.rabbitmq.client.Connection;
import com.rabbitmq.client.ConnectionFactory;
import com.rabbitmq.client.DeliverCallback;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentSkipListMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.locks.ReentrantLock;

/**
 * RabbitMQ: durable topic exchange per channel (routing key = event type), one durable queue per consumer group, persistent messages
 * with publisher confirms, manual acknowledgements, prefetch = concurrency and a durable {@code <channel>.dlq} exchange and queue.
 * Topology is declared with fixed arguments: if it already exists with different arguments RabbitMQ refuses and the error surfaces;
 * PSO never deletes or redeclares existing topology. The client library recovers connections and consumers automatically.
 */
public final class RabbitMqAdapter implements DispatchAdapter, com.pso.dispatch.BacklogProbe {

    public record Config(String url, String exchangePrefix) {
    }

    private final Config cfg;
    private Connection connection;
    private Channel pub;
    private final Set<String> declared = new HashSet<>();
    private final Set<String> returned = ConcurrentHashMap.newKeySet();
    /** a channel is not safe for concurrent use: held to declare and write, not while the broker confirms */
    private final ReentrantLock writing = new ReentrantLock();
    /** sequence number of the publisher channel -> true (accepted) or false (refused) */
    private final ConcurrentSkipListMap<Long, CompletableFuture<Boolean>> unconfirmed = new ConcurrentSkipListMap<>();
    private final Set<String> awaited = ConcurrentHashMap.newKeySet();
    /** a declaration the broker did not answer in time: the channel takes no other one before it */
    private CompletableFuture<?> declaring;
    private final List<Channel> channels = new ArrayList<>();

    public RabbitMqAdapter(Config cfg) {
        this.cfg = cfg;
    }

    @Override
    public Capabilities capabilities() {
        return new Capabilities("rabbitmq", "publisher confirm for a persistent message routed to a durable queue", "none", false);
    }

    private String ex(String channel) {
        return cfg.exchangePrefix() + channel;
    }

    @Override
    public boolean delayedRetry() {
        return true;
    }

    /**
     * Delayed retry mode: one durable TTL queue per tier, dead-lettering through the default exchange into the group's main queue only
     * (a queue TTL, not a per-message expiration, so a long delay never holds back a short one).
     */
    private void declareRetryQueues(Channel ch, Subscription s, String queue) throws java.io.IOException {
        for (long ms : s.retryTiers()) {
            Map<String, Object> args = new HashMap<>();
            args.put("x-message-ttl", (int) Math.min(Integer.MAX_VALUE, ms));
            args.put("x-dead-letter-exchange", "");
            args.put("x-dead-letter-routing-key", queue);
            ch.queueDeclare(DelayedRetry.rabbitRetryQueue(cfg.exchangePrefix(), s.channel(), s.group(), ms), true, false, false, args);
        }
    }

    /** Publishes a scheduled retry to its tier queue (default exchange, persistent, mandatory) and waits for the broker's confirm. */
    private void sendRetry(String retryQueue, byte[] body, AMQP.BasicProperties original, Map<String, String> retryHeaders) {
        if (pub == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected");
        }
        String messageId = original != null && original.getMessageId() != null ? original.getMessageId() : "retry-" + UUID.randomUUID();
        AMQP.BasicProperties props = new AMQP.BasicProperties.Builder().deliveryMode(2).contentType(original != null && original.getContentType() != null ? original.getContentType() : "application/json")
            .messageId(messageId).headers(new HashMap<>(retryHeaders)).build();
        if (!transmit(retryQueue, null, "", retryQueue, props, body, Deadline.of(PublishOptions.none()))) {
            throw new DispatchException("PSO_DISPATCH_UNROUTABLE", "the retry queue \"" + retryQueue + "\" does not exist: the retry was not scheduled");
        }
    }

    @Override
    public synchronized void connect() {
        try {
            ConnectionFactory f = new ConnectionFactory();
            f.setUri(cfg.url());
            f.setAutomaticRecoveryEnabled(true);
            f.setTopologyRecoveryEnabled(true);
            f.setNetworkRecoveryInterval(2000);
            f.setRequestedHeartbeat(15);
            connection = f.newConnection("pso-dispatch");
            pub = connection.createChannel();
            pub.confirmSelect();
            pub.addReturnListener(r -> {
                String id = r.getProperties() == null ? null : r.getProperties().getMessageId();
                if (id != null && awaited.contains(id)) {
                    returned.add(id);
                }
            });
            pub.addConfirmListener((tag, multiple) -> settle(tag, multiple, true), (tag, multiple) -> settle(tag, multiple, false));
            // the confirms of a lost connection never arrive, and a recovered channel counts from 1 again
            pub.addShutdownListener(cause -> {
                List<CompletableFuture<Boolean>> lost = new ArrayList<>(unconfirmed.values());
                unconfirmed.clear();
                lost.forEach(waiting -> waiting.completeExceptionally(cause));
            });
        } catch (Exception e) {
            throw new DispatchException("PSO_DISPATCH_CONNECT", "cannot connect to RabbitMQ (" + e.getClass().getSimpleName() + ")", e);
        }
    }

    private void settle(long tag, boolean multiple, boolean accepted) {
        if (!multiple) {
            CompletableFuture<Boolean> one = unconfirmed.remove(tag);
            if (one != null) {
                one.complete(accepted);
            }
            return;
        }
        for (Map.Entry<Long, CompletableFuture<Boolean>> e = unconfirmed.pollFirstEntry(); e != null; e = unconfirmed.pollFirstEntry()) {
            if (e.getKey() > tag) {
                unconfirmed.put(e.getKey(), e.getValue());
                return;
            }
            e.getValue().complete(accepted);
        }
    }

    /**
     * Publishes one message and waits for its confirm. Every step has the time the ones before it left, and only a message that was
     * written counts as "may still be delivered". A late confirm is ignored; the channel stays usable.
     *
     * @param declare the channel whose exchange must exist, or null
     * @return false when no queue took the message
     */
    private boolean transmit(String target, String declare, String exchange, String routingKey, AMQP.BasicProperties props, byte[] body, Deadline limit) {
        Channel ch = pub;
        String messageId = props.getMessageId();
        CompletableFuture<Boolean> confirm = new CompletableFuture<>();
        long seq = 0;
        try {
            if (!writing.tryLock(limit.left(), TimeUnit.MILLISECONDS)) {
                throw BrokerUnavailableException.notSent(target, limit.reason());
            }
            try {
                if (declare != null) {
                    prepareExchange(ch, declare, limit);
                }
                awaited.add(messageId);
                seq = ch.getNextPublishSeqNo();
                unconfirmed.put(seq, confirm);
                try {
                    ch.basicPublish(exchange, routingKey, true, props, body);
                } catch (com.rabbitmq.client.AlreadyClosedException e) {
                    unconfirmed.remove(seq, confirm);
                    throw e;
                }
            } finally {
                writing.unlock();
            }
            if (!confirm.get(Math.max(1, limit.left()), TimeUnit.MILLISECONDS)) {
                throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + target + " failed: the broker refused the message");
            }
            return !returned.contains(messageId);
        } catch (TimeoutException e) {
            throw BrokerUnavailableException.notConfirmed(target, limit.reason());
        } catch (com.rabbitmq.client.AlreadyClosedException e) {
            if (e.isHardError()) {
                throw BrokerUnavailableException.notSent(target, "the connection to RabbitMQ is lost");
            }
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + target + " failed (" + e.getClass().getSimpleName() + ")", e);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + target + " was interrupted");
        } catch (ExecutionException e) {
            if (e.getCause() instanceof com.rabbitmq.client.ShutdownSignalException s && s.isHardError()) {
                throw BrokerUnavailableException.notConfirmed(target, "the connection to RabbitMQ was lost");
            }
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + target + " failed (" + e.getCause().getClass().getSimpleName() + ")", e.getCause());
        } catch (java.io.IOException e) {
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + target + " failed (" + e.getClass().getSimpleName() + ")", e);
        } finally {
            if (seq > 0) {
                unconfirmed.remove(seq, confirm);
            }
            awaited.remove(messageId);
            returned.remove(messageId);
        }
    }

    /** The first event of a channel declares its exchange. The plain call of the client has no limit of its own, so a first one is timed. */
    private void prepareExchange(Channel ch, String channel, Deadline limit) throws java.io.IOException, InterruptedException {
        synchronized (declared) {
            if (declared.contains(channel)) {
                return;
            }
        }
        try {
            if (declaring != null && !declaring.isDone()) {
                try {
                    declaring.get(limit.left(), TimeUnit.MILLISECONDS);
                } catch (ExecutionException e) {
                    // the failure of another publication
                }
            }
            declaring = ch.asyncCompletableRpc(new AMQP.Exchange.Declare.Builder().exchange(ex(channel)).type(BuiltinExchangeType.TOPIC.getType()).durable().build());
            declaring.get(limit.left(), TimeUnit.MILLISECONDS);
        } catch (TimeoutException e) {
            throw BrokerUnavailableException.notSent(channel, limit.reason());
        } catch (ExecutionException e) {
            if (e.getCause() instanceof com.rabbitmq.client.ShutdownSignalException s && s.isHardError()) {
                throw BrokerUnavailableException.notSent(channel, "the connection to RabbitMQ was lost");
            }
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + channel + " failed (" + e.getCause().getClass().getSimpleName() + ")", e.getCause());
        }
        declareExchange(ch, channel); // answered just now; this one is what the client repeats after a reconnection
    }

    private void declareExchange(Channel ch, String channel) throws java.io.IOException {
        synchronized (declared) {
            if (declared.contains(channel)) {
                return;
            }
            ch.exchangeDeclare(ex(channel), BuiltinExchangeType.TOPIC, true);
            declared.add(channel);
        }
    }

    private void declareDlq(Channel ch, String dlq) throws java.io.IOException {
        declareExchange(ch, dlq);
        ch.queueDeclare(ex(dlq), true, false, false, null);
        ch.queueBind(ex(dlq), ex(dlq), "#");
    }

    @Override
    public PublishResult publish(String channel, Envelope e, PublishOptions o) {
        return send(channel, e.bytes(), e.type(), e.id(), o);
    }

    @Override
    public PublishResult publishRaw(String channel, byte[] body, PublishOptions o) {
        if (channel.endsWith(".dlq")) {
            writing.lock();
            try {
                declareDlq(pub, channel);
            } catch (java.io.IOException e) {
                throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "cannot declare " + channel + " (" + e.getClass().getSimpleName() + ")", e);
            } finally {
                writing.unlock();
            }
        }
        return send(channel, body, "dead", null, o);
    }

    private PublishResult send(String channel, byte[] body, String routingKey, String id, PublishOptions o) {
        if (pub == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected");
        }
        String messageId = id != null ? id : "raw-" + UUID.randomUUID();
        Map<String, Object> headers = new HashMap<>();
        if (o.headers() != null) {
            headers.putAll(o.headers());
        }
        AMQP.BasicProperties props = new AMQP.BasicProperties.Builder().deliveryMode(2).contentType("application/json").messageId(messageId).headers(headers).build();
        if (!transmit(channel, channel, ex(channel), routingKey, props, body, Deadline.of(o))) {
            throw new DispatchException("PSO_DISPATCH_UNROUTABLE", "no queue is bound to \"" + channel + "\" yet (no consumer group has declared its queue): the message was not accepted");
        }
        return new PublishResult(id != null ? id : messageId, channel, "rabbitmq", null, capabilities().publishAck());
    }

    @Override
    public SubscriptionHandle subscribe(Subscription s) {
        try {
            Channel ch = connection.createChannel();
            synchronized (channels) {
                channels.add(ch);
            }
            declareExchange(ch, s.channel());
            String queue = ex(s.channel()) + "." + s.group();
            ch.queueDeclare(queue, true, false, false, null);
            ch.queueBind(queue, ex(s.channel()), "#");
            declareRetryQueues(ch, s, queue);
            declareDlq(ch, s.channel() + ".dlq");
            ch.basicQos(s.concurrency());
            AtomicInteger inFlight = new AtomicInteger();
            DeliverCallback cb = (tag, msg) -> {
                inFlight.incrementAndGet();
                Map<String, String> headers = new HashMap<>();
                if (msg.getProperties().getHeaders() != null) {
                    msg.getProperties().getHeaders().forEach((k, v) -> headers.put(k, String.valueOf(v)));
                }
                Delivery d = new Delivery() {
                    private boolean done;

                    @Override public String channel() { return s.channel(); }
                    @Override public byte[] body() { return msg.getBody(); }
                    @Override public Map<String, String> headers() { return headers; }

                    @Override
                    public void ack() {
                        synchronized (this) {
                            if (done) {
                                return;
                            }
                            done = true;
                        }
                        try {
                            synchronized (ch) {
                                ch.basicAck(msg.getEnvelope().getDeliveryTag(), false);
                            }
                        } catch (java.io.IOException ignored) {
                            // the connection is gone: RabbitMQ redelivers the unacknowledged message
                        } finally {
                            inFlight.decrementAndGet();
                        }
                    }

                    @Override
                    public void nack() {
                        synchronized (this) {
                            if (done) {
                                return;
                            }
                            done = true;
                        }
                        try {
                            Thread.sleep(1000); // never an immediate requeue loop
                            synchronized (ch) {
                                ch.basicNack(msg.getEnvelope().getDeliveryTag(), false, true);
                            }
                        } catch (java.io.IOException | InterruptedException ignored) {
                            // the broker requeues unacknowledged messages itself
                        } finally {
                            inFlight.decrementAndGet();
                        }
                    }

                    @Override
                    public void retryLater(long delayMillis, Map<String, String> retryHeaders) {
                        synchronized (this) {
                            if (done) {
                                return;
                            }
                        }
                        sendRetry(DelayedRetry.rabbitRetryQueue(cfg.exchangePrefix(), s.channel(), s.group(), delayMillis), msg.getBody(), msg.getProperties(), retryHeaders);
                        ack(); // only after the broker confirmed the scheduled copy
                    }
                };
                Thread.ofVirtual().start(() -> {
                    try {
                        s.handler().onMessage(d);
                    } catch (Exception ex) {
                        d.nack();
                    }
                });
            };
            String tag = ch.basicConsume(queue, false, cb, consumerTag -> { });
            return timeout -> {
                try {
                    ch.basicCancel(tag);
                } catch (Exception ignored) {
                    // already closed
                }
                long end = System.currentTimeMillis() + timeout;
                while (inFlight.get() > 0 && System.currentTimeMillis() < end) {
                    try {
                        Thread.sleep(10);
                    } catch (InterruptedException e) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
                try {
                    ch.close();
                } catch (Exception ignored) {
                    // already closed
                }
            };
        } catch (java.io.IOException e) {
            throw new DispatchException("PSO_DISPATCH_SUBSCRIBE", "cannot subscribe to " + s.channel() + " (" + e.getClass().getSimpleName() + ")", e);
        }
    }

    @Override
    public Health health() {
        return connection != null && connection.isOpen() ? new Health(true, "connection open") : new Health(false, "not connected");
    }

    @Override
    public synchronized void close() {
        try {
            if (connection != null) {
                connection.close(5000);
            }
        } catch (Exception ignored) {
            // already closed
        }
        connection = null;
        pub = null;
    }

    static byte[] utf8(String s) {
        return s.getBytes(StandardCharsets.UTF_8);
    }

    // ------------------------------------------------------------------ BacklogProbe (backlog sampling, never on the message path)

    /**
     * The ready messages of a queue, by a passive declare on a DEDICATED short-lived channel: a passive declare of a missing queue closes
     * the channel it runs on, so it must never be the publisher's or a consumer's.
     */
    private long queueDepth(String queue) {
        Connection c = connection;
        if (c == null || !c.isOpen()) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected");
        }
        Channel ch = null;
        try {
            ch = c.createChannel();
            if (ch == null) {
                throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "no channel available");
            }
            return ch.queueDeclarePassive(queue).getMessageCount();
        } catch (java.io.IOException e) {
            if (e.getCause() instanceof com.rabbitmq.client.ShutdownSignalException s && s.getReason() instanceof AMQP.Channel.Close close && close.getReplyCode() == 404) {
                throw new DispatchException("PSO_DISPATCH_QUEUE_MISSING", "the queue does not exist");
            }
            throw new DispatchException("PSO_DISPATCH_PROBE", "queue declare failed (" + e.getClass().getSimpleName() + ")", e);
        } finally {
            if (ch != null && ch.isOpen()) {
                try {
                    ch.close();
                } catch (Exception ignored) {
                    // already closed
                }
            }
        }
    }

    /** BacklogProbe: the ready messages of the group's queue ({@code <prefix><channel>.<group>}); RabbitMQ has no pending notion here. */
    @Override
    public com.pso.dispatch.BacklogProbe.Backlog consumerBacklog(String channel, String group) {
        return new com.pso.dispatch.BacklogProbe.Backlog(queueDepth(ex(channel) + "." + group), null);
    }

    /** BacklogProbe: the ready messages of the dead-letter queue ({@code <prefix><channel>.dlq}, declared by every consumer of the channel). */
    @Override
    public long deadLetterDepth(String deadLetterChannel) {
        return queueDepth(ex(deadLetterChannel));
    }
}
