package com.pso.dispatch.kafka;

import com.pso.dispatch.BrokerUnavailableException;
import com.pso.dispatch.Deadline;
import com.pso.dispatch.DelayedRetry;
import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.DispatchException;
import com.pso.dispatch.Envelope;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Properties;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.apache.kafka.clients.admin.Admin;
import org.apache.kafka.clients.admin.NewTopic;
import org.apache.kafka.clients.consumer.ConsumerConfig;
import org.apache.kafka.clients.consumer.ConsumerRecord;
import org.apache.kafka.clients.consumer.ConsumerRecords;
import org.apache.kafka.clients.consumer.KafkaConsumer;
import org.apache.kafka.clients.consumer.OffsetAndMetadata;
import org.apache.kafka.clients.producer.KafkaProducer;
import org.apache.kafka.clients.producer.ProducerConfig;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.apache.kafka.clients.producer.RecordMetadata;
import org.apache.kafka.common.TopicPartition;
import org.apache.kafka.common.header.Header;
import org.apache.kafka.common.header.internals.RecordHeader;
import org.apache.kafka.common.serialization.ByteArrayDeserializer;
import org.apache.kafka.common.serialization.ByteArraySerializer;
import org.apache.kafka.common.serialization.StringDeserializer;
import org.apache.kafka.common.serialization.StringSerializer;

/**
 * Kafka (and Redpanda): topic = channel, partition key = the event key (ordering only per key / partition, never global), producer
 * acks=all with idempotence, consumer groups, offsets committed only AFTER the handler succeeded. A message that is being retried
 * blocks later messages of its partition, so retries are bounded.
 */
public final class KafkaAdapter implements DispatchAdapter, com.pso.dispatch.BacklogProbe {

    public record Config(List<String> bootstrapServers, String clientId, boolean createTopics, int partitions, int replicationFactor, boolean ssl,
                         String saslMechanism, String saslUsername, String saslPassword) {
    }

    private final Config cfg;
    private KafkaProducer<String, byte[]> producer;
    private Admin admin;
    private final Set<String> topics = java.util.concurrent.ConcurrentHashMap.newKeySet();
    private final java.util.concurrent.locks.ReentrantLock preparing = new java.util.concurrent.locks.ReentrantLock();

    public KafkaAdapter(Config cfg) {
        this.cfg = cfg;
    }

    @Override
    public Capabilities capabilities() {
        return new Capabilities("kafka", "acks=all: acknowledged by all in-sync replicas (durability depends on min.insync.replicas)", "per-key", true);
    }

    private Properties base() {
        Properties p = new Properties();
        p.put("bootstrap.servers", String.join(",", cfg.bootstrapServers()));
        p.put("client.id", cfg.clientId());
        if (cfg.ssl()) {
            p.put("security.protocol", cfg.saslMechanism() != null ? "SASL_SSL" : "SSL");
        }
        if (cfg.saslMechanism() != null) {
            String mech = switch (cfg.saslMechanism()) {
                case "plain" -> "PLAIN";
                case "scram-sha-256" -> "SCRAM-SHA-256";
                default -> "SCRAM-SHA-512";
            };
            String module = mech.equals("PLAIN") ? "org.apache.kafka.common.security.plain.PlainLoginModule" : "org.apache.kafka.common.security.scram.ScramLoginModule";
            p.put("sasl.mechanism", mech);
            p.put("sasl.jaas.config", module + " required username=\"" + cfg.saslUsername().replace("\"", "") + "\" password=\"" + cfg.saslPassword().replace("\"", "") + "\";");
        }
        return p;
    }

    @Override
    public synchronized void connect() {
        try {
            admin = Admin.create(base());
            admin.listTopics().names().get(15, TimeUnit.SECONDS); // proves the brokers are reachable
            Properties p = base();
            p.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class.getName());
            p.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, ByteArraySerializer.class.getName());
            p.put(ProducerConfig.ACKS_CONFIG, "all");
            p.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, "true");
            p.put(ProducerConfig.DELIVERY_TIMEOUT_MS_CONFIG, "30000");
            p.put(ProducerConfig.REQUEST_TIMEOUT_MS_CONFIG, "15000");
            p.put(ProducerConfig.MAX_BLOCK_MS_CONFIG, String.valueOf(BLOCK_MILLIS));
            producer = new KafkaProducer<>(p);
        } catch (Exception e) {
            if (admin != null) {
                admin.close(Duration.ofSeconds(1));
                admin = null;
            }
            throw new DispatchException("PSO_DISPATCH_CONNECT", "cannot connect to Kafka (" + e.getClass().getSimpleName() + ")", e);
        }
    }

    /** The client may block a caller for this long; {@link #send} repeats the call until its own limit. */
    private static final int BLOCK_MILLIS = 100;

    /** @param limit of a publication; null while subscribing, which has the time of the start-up */
    private void ensureTopic(String topic, Deadline limit) {
        if (topics.contains(topic)) {
            return;
        }
        try {
            if (limit == null) {
                preparing.lock();
            } else if (!preparing.tryLock(limit.left(), TimeUnit.MILLISECONDS)) {
                throw BrokerUnavailableException.notSent(topic, limit.reason());
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DispatchException("PSO_DISPATCH_TOPOLOGY", "preparing topic " + topic + " was interrupted");
        }
        try {
            if (topics.contains(topic)) {
                return;
            }
            try {
                if (!admin.listTopics().names().get(limit == null ? 15_000 : limit.left(), TimeUnit.MILLISECONDS).contains(topic)) {
                    if (!cfg.createTopics()) {
                        throw new DispatchException("PSO_DISPATCH_TOPOLOGY_MISSING", "topic \"" + topic + "\" does not exist and pso.dispatch.kafka.topic-creation is REQUIRE");
                    }
                    try {
                        admin.createTopics(List.of(new NewTopic(topic, cfg.partitions(), (short) cfg.replicationFactor()))).all().get(limit == null ? 30_000 : limit.left(), TimeUnit.MILLISECONDS);
                    } catch (ExecutionException e) {
                        if (!(e.getCause() instanceof org.apache.kafka.common.errors.TopicExistsException)) {
                            throw e;
                        }
                    }
                }
                topics.add(topic);
            } catch (DispatchException e) {
                throw e;
            } catch (Exception e) {
                if (limit != null && e instanceof java.util.concurrent.TimeoutException) {
                    throw BrokerUnavailableException.notSent(topic, limit.reason());
                }
                throw new DispatchException("PSO_DISPATCH_TOPOLOGY", "cannot prepare topic " + topic + " (" + e.getClass().getSimpleName() + ")", e);
            }
        } finally {
            preparing.unlock();
        }
    }

    @Override
    public PublishResult publish(String channel, Envelope e, PublishOptions o) {
        return send(channel, e.bytes(), o, e.id());
    }

    @Override
    public PublishResult publishRaw(String channel, byte[] body, PublishOptions o) {
        return send(channel, body, o, null);
    }

    private PublishResult send(String channel, byte[] body, PublishOptions o, String id) {
        if (producer == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected");
        }
        Deadline limit = Deadline.of(o);
        ensureTopic(channel, limit);
        List<Header> headers = new ArrayList<>();
        if (o.headers() != null) {
            o.headers().forEach((k, v) -> headers.add(new RecordHeader(k, v.getBytes(StandardCharsets.UTF_8))));
        }
        try {
            RecordMetadata m = handOver(new ProducerRecord<>(channel, null, o.key(), body, headers), limit).get(Math.max(1, limit.left()), TimeUnit.MILLISECONDS);
            return new PublishResult(id != null ? id : m.partition() + ":" + m.offset(), channel, "kafka", m.partition() + ":" + m.offset(), capabilities().publishAck());
        } catch (java.util.concurrent.TimeoutException e) {
            throw BrokerUnavailableException.notConfirmed(channel, limit.reason());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + channel + " was interrupted");
        } catch (ExecutionException e) {
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + channel + " failed (" + e.getCause().getClass().getSimpleName() + ")", e.getCause());
        }
    }

    /**
     * Gives the record to the client, which sends it from then on. Before that it needs the partitions of the topic and room in its buffer:
     * a record refused for one of the two was not taken, so it is offered again until the limit.
     */
    private Future<RecordMetadata> handOver(ProducerRecord<String, byte[]> record, Deadline limit) throws InterruptedException {
        while (true) {
            Future<RecordMetadata> taken = producer.send(record);
            if (!taken.isDone()) {
                return taken;
            }
            try {
                taken.get();
                return taken;
            } catch (ExecutionException e) {
                if (!(e.getCause() instanceof org.apache.kafka.common.errors.TimeoutException)) {
                    return taken;
                }
            }
            if (limit.expired()) {
                throw BrokerUnavailableException.notSent(record.topic(), limit.reason());
            }
        }
    }

    private static final class Slot {
        final ConsumerRecord<String, byte[]> record;
        volatile boolean acked;

        Slot(ConsumerRecord<String, byte[]> r) {
            this.record = r;
        }
    }

    @Override
    public boolean delayedRetry() {
        return true;
    }

    /** A record handed to the runtime; ack / nack mark the slot, the loop commits. retryLater produces to the tier topic first. */
    private Delivery delivery(Subscription s, Slot slot) {
        Map<String, String> headers = new HashMap<>();
        for (Header h : slot.record.headers()) {
            headers.put(h.key(), h.value() == null ? "" : new String(h.value(), StandardCharsets.UTF_8));
        }
        return new Delivery() {
            @Override public String channel() { return s.channel(); }
            @Override public byte[] body() { return slot.record.value(); }
            @Override public Map<String, String> headers() { return headers; }
            @Override public void ack() { slot.acked = true; }
            @Override public void nack() { slot.acked = false; }

            @Override
            public void retryLater(long delayMillis, Map<String, String> retryHeaders) {
                send(DelayedRetry.kafkaRetryTopic(s.channel(), s.group(), delayMillis), slot.record.value(), new PublishOptions(slot.record.key(), 30_000, retryHeaders), null);
                slot.acked = true; // the scheduled copy is acknowledged by all in-sync replicas: the original offset may be committed
            }
        };
    }

    /**
     * Delayed retry mode: a consumer of group {@code <group>.retry} on the tier topics. A record not yet due pauses its partition, which is
     * sought back to it and resumed at the due time (the poll timeout is the timer; heartbeats continue). A due record is handed to the
     * runtime on the original channel; ack commits offset + 1, nack leaves it uncommitted (read again after a short pause).
     */
    private SubscriptionHandle retryConsumer(Subscription s) {
        List<String> tierTopics = new ArrayList<>();
        for (long ms : s.retryTiers()) {
            String topic = DelayedRetry.kafkaRetryTopic(s.channel(), s.group(), ms);
            ensureTopic(topic, null);
            tierTopics.add(topic);
        }
        Properties p = base();
        p.put(ConsumerConfig.GROUP_ID_CONFIG, DelayedRetry.kafkaRetryGroup(s.group()));
        p.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class.getName());
        p.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, ByteArrayDeserializer.class.getName());
        p.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, "false");
        p.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        p.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, String.valueOf(s.batchSize()));
        p.put(ConsumerConfig.SESSION_TIMEOUT_MS_CONFIG, "15000");
        p.put(ConsumerConfig.MAX_POLL_INTERVAL_MS_CONFIG, "300000");
        KafkaConsumer<String, byte[]> consumer = new KafkaConsumer<>(p);
        consumer.subscribe(tierTopics);
        boolean[] running = {true};
        Thread loop = Thread.ofPlatform().name("pso-kafka-retry-" + s.channel()).start(() -> {
            Map<TopicPartition, Long> resumeAt = new HashMap<>();
            try {
                while (running[0]) {
                    long now = System.currentTimeMillis();
                    long wait = 300;
                    for (var it = resumeAt.entrySet().iterator(); it.hasNext(); ) {
                        var e = it.next();
                        if (e.getValue() <= now) {
                            if (consumer.assignment().contains(e.getKey())) {
                                consumer.resume(List.of(e.getKey()));
                            }
                            it.remove();
                        } else {
                            wait = Math.min(wait, e.getValue() - now);
                        }
                    }
                    ConsumerRecords<String, byte[]> records = consumer.poll(Duration.ofMillis(Math.max(5, wait)));
                    for (TopicPartition tp : records.partitions()) {
                        for (ConsumerRecord<String, byte[]> r : records.records(tp)) {
                            if (!running[0]) {
                                consumer.seek(tp, r.offset());
                                break;
                            }
                            Slot slot = new Slot(r);
                            Delivery d = delivery(s, slot);
                            long due = DelayedRetry.due(d.headers());
                            if (due > System.currentTimeMillis()) {
                                consumer.pause(List.of(tp));
                                consumer.seek(tp, r.offset());
                                resumeAt.put(tp, due);
                                break;
                            }
                            try {
                                s.handler().onMessage(d);
                            } catch (Exception ex) {
                                slot.acked = false;
                            }
                            if (slot.acked) {
                                consumer.commitSync(Map.of(tp, new OffsetAndMetadata(r.offset() + 1)));
                            } else {
                                consumer.pause(List.of(tp)); // read again shortly, never a hot loop
                                consumer.seek(tp, r.offset());
                                resumeAt.put(tp, System.currentTimeMillis() + 1000);
                                break;
                            }
                        }
                    }
                }
            } catch (org.apache.kafka.common.errors.WakeupException ignored) {
                // stop requested
            } finally {
                try {
                    consumer.close(Duration.ofSeconds(5));
                } catch (RuntimeException ignored) {
                    // already closed
                }
            }
        });
        return timeout -> {
            running[0] = false;
            consumer.wakeup();
            try {
                loop.join(timeout + 5000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        };
    }

    @Override
    public SubscriptionHandle subscribe(Subscription s) {
        SubscriptionHandle retries = s.retryTiers().isEmpty() ? null : retryConsumer(s);
        SubscriptionHandle main = subscribeMain(s);
        return retries == null ? main : timeout -> {
            main.stop(timeout);
            retries.stop(timeout);
        };
    }

    private SubscriptionHandle subscribeMain(Subscription s) {
        ensureTopic(s.channel(), null);
        Properties p = base();
        p.put(ConsumerConfig.GROUP_ID_CONFIG, s.group());
        p.put(ConsumerConfig.KEY_DESERIALIZER_CLASS_CONFIG, StringDeserializer.class.getName());
        p.put(ConsumerConfig.VALUE_DESERIALIZER_CLASS_CONFIG, ByteArrayDeserializer.class.getName());
        p.put(ConsumerConfig.ENABLE_AUTO_COMMIT_CONFIG, "false");
        p.put(ConsumerConfig.AUTO_OFFSET_RESET_CONFIG, "earliest");
        p.put(ConsumerConfig.MAX_POLL_RECORDS_CONFIG, String.valueOf(s.batchSize()));
        p.put(ConsumerConfig.SESSION_TIMEOUT_MS_CONFIG, "15000");
        p.put(ConsumerConfig.MAX_POLL_INTERVAL_MS_CONFIG, "300000");
        KafkaConsumer<String, byte[]> consumer = new KafkaConsumer<>(p);
        consumer.subscribe(List.of(s.channel()));
        ExecutorService pool = Executors.newVirtualThreadPerTaskExecutor();
        Semaphore partitions = new Semaphore(s.concurrency());
        AtomicInteger inFlight = new AtomicInteger();
        boolean[] running = {true};
        Thread loop = Thread.ofPlatform().name("pso-kafka-" + s.channel()).start(() -> {
            try {
                while (running[0]) {
                    ConsumerRecords<String, byte[]> records = consumer.poll(Duration.ofMillis(300));
                    if (records.isEmpty()) {
                        continue;
                    }
                    Map<TopicPartition, List<Slot>> byPartition = new LinkedHashMap<>();
                    for (ConsumerRecord<String, byte[]> r : records) {
                        byPartition.computeIfAbsent(new TopicPartition(r.topic(), r.partition()), k -> new ArrayList<>()).add(new Slot(r));
                    }
                    Map<TopicPartition, Future<?>> futures = new HashMap<>();
                    for (Map.Entry<TopicPartition, List<Slot>> e : byPartition.entrySet()) {
                        futures.put(e.getKey(), pool.submit(() -> {
                            try {
                                partitions.acquire();
                            } catch (InterruptedException ie) {
                                return;
                            }
                            try {
                                for (Slot slot : e.getValue()) {
                                    inFlight.incrementAndGet();
                                    try {
                                        Delivery d = delivery(s, slot);
                                        try {
                                            s.handler().onMessage(d);
                                        } catch (Exception ex) {
                                            slot.acked = false;
                                        }
                                    } finally {
                                        inFlight.decrementAndGet();
                                    }
                                    if (!slot.acked) {
                                        break; // later messages of this partition wait: the failed one is redelivered first
                                    }
                                }
                            } finally {
                                partitions.release();
                            }
                        }));
                    }
                    Map<TopicPartition, OffsetAndMetadata> commit = new HashMap<>();
                    for (Map.Entry<TopicPartition, Future<?>> f : futures.entrySet()) {
                        try {
                            f.getValue().get();
                        } catch (ExecutionException | InterruptedException ignored) {
                            // treated as not acknowledged below
                        }
                        List<Slot> slots = byPartition.get(f.getKey());
                        long next = -1;
                        for (Slot slot : slots) {
                            if (!slot.acked) {
                                consumer.seek(f.getKey(), slot.record.offset()); // redeliver from the first unacknowledged message
                                break;
                            }
                            next = slot.record.offset() + 1;
                        }
                        if (next >= 0) {
                            commit.put(f.getKey(), new OffsetAndMetadata(next));
                        }
                    }
                    if (!commit.isEmpty()) {
                        consumer.commitSync(commit);
                    }
                }
            } catch (org.apache.kafka.common.errors.WakeupException ignored) {
                // stop requested
            } finally {
                try {
                    consumer.close(Duration.ofSeconds(5));
                } catch (RuntimeException ignored) {
                    // already closed
                }
            }
        });
        return timeout -> {
            running[0] = false;
            consumer.wakeup();
            try {
                loop.join(timeout + 5000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            pool.shutdownNow();
        };
    }

    /** Consumer lag of a group on a topic (diagnostics). */
    public long lag(String channel, String group) {
        try {
            var committed = admin.listConsumerGroupOffsets(group).partitionsToOffsetAndMetadata().get(15, TimeUnit.SECONDS);
            Map<TopicPartition, org.apache.kafka.clients.admin.OffsetSpec> req = new HashMap<>();
            for (var pi : admin.describeTopics(List.of(channel)).allTopicNames().get(15, TimeUnit.SECONDS).get(channel).partitions()) {
                req.put(new TopicPartition(channel, pi.partition()), org.apache.kafka.clients.admin.OffsetSpec.latest());
            }
            long lag = 0;
            for (var e : admin.listOffsets(req).all().get(15, TimeUnit.SECONDS).entrySet()) {
                OffsetAndMetadata c = committed.get(e.getKey());
                lag += Math.max(0, e.getValue().offset() - (c == null ? 0 : c.offset()));
            }
            return lag;
        } catch (Exception e) {
            return -1;
        }
    }

    @Override
    public Health health() {
        try {
            admin.listTopics().names().get(10, TimeUnit.SECONDS);
            return new Health(true, "metadata request answered");
        } catch (Exception e) {
            return new Health(false, "metadata request failed (" + e.getClass().getSimpleName() + ")");
        }
    }

    @Override
    public synchronized void close() {
        if (producer != null) {
            producer.close(Duration.ofSeconds(5));
            producer = null;
        }
        if (admin != null) {
            admin.close(Duration.ofSeconds(5));
            admin = null;
        }
    }

    // ------------------------------------------------------------------ BacklogProbe (backlog sampling, never on the message path)

    private Admin probeAdmin() {
        Admin a = admin;
        if (a == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected");
        }
        return a;
    }

    private static <T> T await(org.apache.kafka.common.KafkaFuture<T> f) throws Exception {
        try {
            return f.get(15, TimeUnit.SECONDS);
        } catch (ExecutionException e) {
            throw e.getCause() instanceof Exception c ? c : e;
        }
    }

    /** latest and earliest offsets of every partition of a topic: [0] = end (high), [1] = start (low) */
    private static List<Map<TopicPartition, Long>> offsets(Admin a, String topic) throws Exception {
        Map<TopicPartition, org.apache.kafka.clients.admin.OffsetSpec> latest = new HashMap<>(), earliest = new HashMap<>();
        for (var pi : await(a.describeTopics(List.of(topic)).allTopicNames()).get(topic).partitions()) {
            latest.put(new TopicPartition(topic, pi.partition()), org.apache.kafka.clients.admin.OffsetSpec.latest());
            earliest.put(new TopicPartition(topic, pi.partition()), org.apache.kafka.clients.admin.OffsetSpec.earliest());
        }
        Map<TopicPartition, Long> high = new HashMap<>(), low = new HashMap<>();
        await(a.listOffsets(latest).all()).forEach((tp, r) -> high.put(tp, r.offset()));
        await(a.listOffsets(earliest).all()).forEach((tp, r) -> low.put(tp, r.offset()));
        return List.of(high, low);
    }

    /**
     * BacklogProbe: end offset minus committed offset summed over the partitions of the channel; a partition without a commit counts from
     * its first retained offset. Kafka has no pending notion here.
     */
    @Override
    public com.pso.dispatch.BacklogProbe.Backlog consumerBacklog(String channel, String group) throws Exception {
        Admin a = probeAdmin();
        List<Map<TopicPartition, Long>> o = offsets(a, channel);
        Map<TopicPartition, OffsetAndMetadata> committed = await(a.listConsumerGroupOffsets(group).partitionsToOffsetAndMetadata());
        long lag = 0;
        for (Map.Entry<TopicPartition, Long> e : o.get(0).entrySet()) {
            OffsetAndMetadata c = committed == null ? null : committed.get(e.getKey());
            long from = c != null && c.offset() >= 0 ? c.offset() : o.get(1).getOrDefault(e.getKey(), 0L);
            lag += Math.max(0, e.getValue() - from);
        }
        return new com.pso.dispatch.BacklogProbe.Backlog(lag, null);
    }

    /** BacklogProbe: records retained in the dead-letter topic (0 when it does not exist yet: nothing was dead-lettered). */
    @Override
    public long deadLetterDepth(String deadLetterChannel) throws Exception {
        Admin a = probeAdmin();
        if (!topics.contains(deadLetterChannel) && !await(a.listTopics().names()).contains(deadLetterChannel)) {
            return 0;
        }
        List<Map<TopicPartition, Long>> o = offsets(a, deadLetterChannel);
        long depth = 0;
        for (Map.Entry<TopicPartition, Long> e : o.get(0).entrySet()) {
            depth += Math.max(0, e.getValue() - o.get(1).getOrDefault(e.getKey(), 0L));
        }
        return depth;
    }
}
