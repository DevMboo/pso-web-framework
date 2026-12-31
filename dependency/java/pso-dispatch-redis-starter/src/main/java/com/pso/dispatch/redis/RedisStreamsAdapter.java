package com.pso.dispatch.redis;

import com.pso.dispatch.BrokerUnavailableException;
import com.pso.dispatch.Deadline;
import com.pso.dispatch.DelayedRetry;
import com.pso.dispatch.DispatchAdapter;
import com.pso.dispatch.DispatchException;
import com.pso.dispatch.Envelope;
import io.lettuce.core.Consumer;
import io.lettuce.core.RedisBusyException;
import io.lettuce.core.RedisClient;
import io.lettuce.core.RedisCommandExecutionException;
import io.lettuce.core.StreamMessage;
import io.lettuce.core.XAddArgs;
import io.lettuce.core.XAutoClaimArgs;
import io.lettuce.core.XGroupCreateArgs;
import io.lettuce.core.XReadArgs;
import io.lettuce.core.api.StatefulRedisConnection;
import io.lettuce.core.codec.ByteArrayCodec;
import io.lettuce.core.codec.RedisCodec;
import io.lettuce.core.codec.StringCodec;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.Semaphore;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * Redis Streams (never Pub/Sub): XADD with approximate MAXLEN retention, consumer groups, XREADGROUP, XACK only after processing and
 * recovery of stale pending entries (XAUTOCLAIM) so a crashed consumer's messages are processed by another one.
 */
public final class RedisStreamsAdapter implements DispatchAdapter, com.pso.dispatch.BacklogProbe {

    public record Config(String url, long maxLength, Duration minIdle, Duration block, boolean createStreams) {
    }

    private static final Logger LOG = LoggerFactory.getLogger(RedisStreamsAdapter.class);
    private static final RedisCodec<String, byte[]> CODEC = RedisCodec.of(StringCodec.UTF8, ByteArrayCodec.INSTANCE);

    private final Config cfg;
    private final String consumer = "c-" + ProcessHandle.current().pid() + "-" + UUID.randomUUID().toString().substring(0, 8);
    private RedisClient client;
    private StatefulRedisConnection<String, byte[]> conn;
    private final List<StatefulRedisConnection<String, byte[]>> readers = new ArrayList<>();

    public RedisStreamsAdapter(Config cfg) {
        this.cfg = cfg;
    }

    @Override
    public Capabilities capabilities() {
        return new Capabilities("redis", "XADD acknowledged by Redis: in memory, durable only if the server persists (AOF) or replicates", "per-key", true);
    }

    @Override
    public boolean delayedRetry() {
        return true;
    }

    /** schedules one retry atomically: ZADD to the delay set, XACK of the delivery it replaces */
    private static final String SCHEDULE = "redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2]) redis.call('XACK', KEYS[2], ARGV[3], ARGV[4]) return 1";
    /** moves the due retries to the retry stream; ZREM first, so parallel movers never move one twice */
    private static final String MOVE = "local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2])) local moved = 0 "
        + "for _, m in ipairs(items) do if redis.call('ZREM', KEYS[1], m) == 1 then local f = cjson.decode(m) "
        + "local args = {'XADD', KEYS[2], 'MAXLEN', '~', ARGV[3], '*'} for i = 2, #f do args[#args + 1] = f[i] end "
        + "redis.call(unpack(args)) moved = moved + 1 end end return moved";
    private static final com.fasterxml.jackson.databind.ObjectMapper JSON = new com.fasterxml.jackson.databind.ObjectMapper();

    private static byte[] utf8(String s) {
        return s.getBytes(java.nio.charset.StandardCharsets.UTF_8);
    }

    /** One pass of the delayed-retry mover: the due retries of (channel, group) go to its retry stream. */
    long moveDue(String channel, String group) {
        Long n = conn.sync().eval(MOVE, io.lettuce.core.ScriptOutputType.INTEGER, new String[] {DelayedRetry.redisDelayedKey(channel, group), DelayedRetry.redisRetryStream(channel, group)},
            utf8(String.valueOf(System.currentTimeMillis())), utf8("100"), utf8(String.valueOf(cfg.maxLength())));
        return n == null ? 0 : n;
    }

    @Override
    public synchronized void connect() {
        try {
            client = RedisClient.create(cfg.url());
            conn = client.connect(CODEC);
            conn.sync().ping();
        } catch (RuntimeException e) {
            throw new DispatchException("PSO_DISPATCH_CONNECT", "cannot connect to Redis (" + e.getClass().getSimpleName() + ")", e);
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
        if (conn == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
        }
        Map<String, byte[]> fields = new HashMap<>();
        fields.put("envelope", body);
        if (o.key() != null) {
            fields.put("key", o.key().getBytes(java.nio.charset.StandardCharsets.UTF_8));
        }
        if (o.headers() != null) {
            o.headers().forEach((k, v) -> fields.put("h:" + k, v.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
        }
        Deadline limit = Deadline.of(o);
        io.lettuce.core.RedisFuture<String> reply = null;
        try {
            // without a connection the client would keep the command and send it after the caller gave up
            while (!conn.isOpen()) {
                if (limit.expired()) {
                    throw BrokerUnavailableException.notSent(channel, limit.reason());
                }
                Thread.sleep(Math.min(20, limit.left() + 1));
            }
            reply = conn.async().xadd(channel, XAddArgs.Builder.maxlen(cfg.maxLength()).approximateTrimming(), fields);
            String position = reply.get(Math.max(1, limit.left()), TimeUnit.MILLISECONDS);
            return new PublishResult(id != null ? id : position, channel, "redis", position, capabilities().publishAck());
        } catch (java.util.concurrent.TimeoutException e) {
            reply.cancel(true); // not repeated after a reconnection
            throw BrokerUnavailableException.notConfirmed(channel, limit.reason());
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + channel + " was interrupted");
        } catch (java.util.concurrent.ExecutionException e) {
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", "publish to " + channel + " failed (" + e.getCause().getClass().getSimpleName() + ")", e.getCause());
        }
    }

    /**
     * Redis lost the group (it restarted without its data, failed over to an empty replica, or the stream was deleted): every read fails from
     * then on. The groups are created again from the start of the stream, so what was published meanwhile is still delivered.
     *
     * @return null when every group exists again, otherwise the reason
     */
    private String recreateGroups(Subscription s, List<String> streams) {
        boolean created = false;
        for (String stream : streams) {
            try {
                conn.sync().xgroupCreate(XReadArgs.StreamOffset.from(stream, "0"), s.group(), XGroupCreateArgs.Builder.mkstream(cfg.createStreams() || !stream.equals(s.channel())));
                created = true;
            } catch (RedisBusyException ignored) {
                // another consumer of the group was faster
            } catch (RuntimeException e) {
                return String.valueOf(e.getMessage()).contains("requires the key to exist") ? "the stream does not exist and pso.dispatch.redis.stream-creation is REQUIRE" : e.getClass().getSimpleName();
            }
        }
        if (created) {
            LOG.warn("the consumer group {} of {} did not exist in Redis any more and was created again: Redis lost its data or the stream was deleted, and events that were not consumed before that are lost", s.group(), s.channel());
        }
        return null;
    }

    @Override
    public SubscriptionHandle subscribe(Subscription s) {
        if (conn == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
        }
        try {
            conn.sync().xgroupCreate(XReadArgs.StreamOffset.from(s.channel(), "0"), s.group(), XGroupCreateArgs.Builder.mkstream(cfg.createStreams()));
        } catch (RedisBusyException ignored) {
            // the group already exists
        } catch (RedisCommandExecutionException e) {
            if (String.valueOf(e.getMessage()).contains("requires the key to exist")) {
                throw new DispatchException("PSO_DISPATCH_TOPOLOGY_MISSING", "stream \"" + s.channel() + "\" does not exist and pso.dispatch.redis.stream-creation is REQUIRE");
            }
            throw new DispatchException("PSO_DISPATCH_SUBSCRIBE", "cannot create consumer group (" + e.getClass().getSimpleName() + ")", e);
        }
        boolean delayed = !s.retryTiers().isEmpty(); // delayed retry mode: the due retries are read by the same group from its retry stream
        String retryStream = DelayedRetry.redisRetryStream(s.channel(), s.group());
        if (delayed) {
            try {
                conn.sync().xgroupCreate(XReadArgs.StreamOffset.from(retryStream, "0"), s.group(), XGroupCreateArgs.Builder.mkstream(true));
            } catch (RedisBusyException ignored) {
                // the group already exists
            } catch (RuntimeException e) {
                throw new DispatchException("PSO_DISPATCH_SUBSCRIBE", "cannot create the retry consumer group (" + e.getClass().getSimpleName() + ")", e);
            }
        }
        StatefulRedisConnection<String, byte[]> reader = client.connect(CODEC); // dedicated: XREADGROUP BLOCK would stall everything else
        synchronized (readers) {
            readers.add(reader);
        }
        List<String> streams = delayed ? List.of(s.channel(), retryStream) : List.of(s.channel());
        Semaphore permits = new Semaphore(s.concurrency());
        AtomicInteger inFlight = new AtomicInteger();
        boolean[] running = {true};
        Thread mover = !delayed ? null : Thread.ofVirtual().name("pso-redis-retry-" + s.channel()).start(() -> {
            while (running[0]) {
                try {
                    moveDue(s.channel(), s.group());
                } catch (RuntimeException e) {
                    // transient: the retries stay in the delay set and move on a later pass
                }
                try {
                    Thread.sleep(250);
                } catch (InterruptedException e) {
                    return;
                }
            }
        });
        Thread loop = Thread.ofVirtual().name("pso-redis-" + s.channel()).start(() -> {
            long lastClaim = 0;
            boolean reported = false;
            while (running[0]) {
                try {
                    int free = permits.availablePermits();
                    if (free <= 0) {
                        Thread.sleep(10);
                        continue;
                    }
                    int count = Math.min(free, s.batchSize());
                    List<StreamMessage<String, byte[]>> batch = new ArrayList<>();
                    if (System.currentTimeMillis() - lastClaim > Math.max(500, cfg.minIdle().toMillis() / 2)) {
                        lastClaim = System.currentTimeMillis();
                        for (String stream : streams) {
                            var claimed = reader.sync().xautoclaim(stream, XAutoClaimArgs.Builder.xautoclaim(Consumer.from(s.group(), consumer), cfg.minIdle(), "0-0").count(count));
                            if (claimed != null && claimed.getMessages() != null) {
                                for (StreamMessage<String, byte[]> cm : claimed.getMessages()) {
                                    batch.add(new StreamMessage<>(stream, cm.getId(), cm.getBody())); // the stream it is acknowledged on
                                }
                            }
                        }
                    }
                    if (batch.isEmpty()) {
                        @SuppressWarnings("unchecked")
                        XReadArgs.StreamOffset<String>[] offsets = delayed
                            ? new XReadArgs.StreamOffset[] {XReadArgs.StreamOffset.lastConsumed(s.channel()), XReadArgs.StreamOffset.lastConsumed(retryStream)}
                            : new XReadArgs.StreamOffset[] {XReadArgs.StreamOffset.lastConsumed(s.channel())};
                        List<StreamMessage<String, byte[]>> read = reader.sync().xreadgroup(Consumer.from(s.group(), consumer), XReadArgs.Builder.count(count).block(cfg.block().toMillis()), offsets);
                        if (read != null) {
                            batch.addAll(read);
                        }
                    }
                    for (StreamMessage<String, byte[]> m : batch) {
                        if (m.getBody() == null || m.getBody().isEmpty()) {
                            continue;
                        }
                        permits.acquire();
                        inFlight.incrementAndGet();
                        Thread.ofVirtual().start(() -> {
                            Delivery d = delivery(s, m, permits, inFlight);
                            try {
                                s.handler().onMessage(d);
                            } catch (Exception ex) {
                                d.nack();
                            }
                        });
                    }
                } catch (InterruptedException e) {
                    return;
                } catch (RuntimeException e) {
                    if (!running[0]) {
                        return;
                    }
                    if (e instanceof RedisCommandExecutionException && String.valueOf(e.getMessage()).startsWith("NOGROUP")) {
                        String reason = recreateGroups(s, streams);
                        if (reason == null) {
                            reported = false;
                            continue;
                        }
                        if (!reported && running[0]) {
                            reported = true;
                            LOG.error("the consumer group {} of {} does not exist in Redis any more and cannot be created again yet; nothing is consumed until it is ({})", s.group(), s.channel(), reason);
                        }
                    }
                    try {
                        Thread.sleep(500); // transient connection problems: Lettuce reconnects; pending messages remain pending
                    } catch (InterruptedException ie) {
                        return;
                    }
                }
            }
        });
        return timeout -> {
            running[0] = false;
            long end = System.currentTimeMillis() + timeout;
            while (inFlight.get() > 0 && System.currentTimeMillis() < end) {
                try {
                    Thread.sleep(10);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
            reader.close();
            loop.interrupt();
            if (mover != null) {
                mover.interrupt();
            }
        };
    }

    private Delivery delivery(Subscription s, StreamMessage<String, byte[]> m, Semaphore permits, AtomicInteger inFlight) {
        Map<String, String> headers = new HashMap<>();
        m.getBody().forEach((k, v) -> {
            if (k.startsWith("h:")) {
                headers.put(k.substring(2), new String(v, java.nio.charset.StandardCharsets.UTF_8));
            }
        });
        byte[] body = m.getBody().get("envelope");
        byte[] key = m.getBody().get("key");
        String source = m.getStream() != null ? m.getStream() : s.channel(); // the main stream, or the group's retry stream (delayed mode)
        return new Delivery() {
            private boolean done;

            @Override public String channel() { return s.channel(); }
            @Override public byte[] body() { return body; }
            @Override public Map<String, String> headers() { return headers; }

            @Override
            public synchronized void ack() {
                if (done) {
                    return;
                }
                done = true;
                try {
                    conn.sync().xack(source, s.group(), m.getId());
                } finally {
                    inFlight.decrementAndGet();
                    permits.release();
                }
            }

            @Override
            public synchronized void nack() {
                if (done) {
                    return;
                }
                done = true; // stays pending: reclaimed after pso.dispatch.redis.min-idle
                inFlight.decrementAndGet();
                permits.release();
            }

            @Override
            public synchronized void retryLater(long delayMillis, Map<String, String> retryHeaders) {
                if (done) {
                    return;
                }
                // the member is a uuid followed by the stream entry's field/value pairs, exactly as the main stream stores them
                List<String> member = new ArrayList<>(List.of(UUID.randomUUID().toString(), "envelope", new String(body, java.nio.charset.StandardCharsets.UTF_8)));
                if (key != null) {
                    member.add("key");
                    member.add(new String(key, java.nio.charset.StandardCharsets.UTF_8));
                }
                retryHeaders.forEach((k, v) -> {
                    member.add("h:" + k);
                    member.add(v);
                });
                long due = DelayedRetry.due(retryHeaders);
                String text;
                try {
                    text = JSON.writeValueAsString(member);
                } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
                    throw new DispatchException("PSO_DISPATCH_RETRY", "cannot encode the retry (" + e.getClass().getSimpleName() + ")", e);
                }
                conn.sync().eval(SCHEDULE, io.lettuce.core.ScriptOutputType.INTEGER, new String[] {DelayedRetry.redisDelayedKey(s.channel(), s.group()), source},
                    utf8(String.valueOf(due > 0 ? due : System.currentTimeMillis() + delayMillis)), utf8(text), utf8(s.group()), utf8(m.getId()));
                done = true; // scheduled and acknowledged in one atomic step
                inFlight.decrementAndGet();
                permits.release();
            }
        };
    }

    /** Pending entries of a consumer group (diagnostics). */
    public long pending(String channel, String group) {
        try {
            return conn.sync().xpending(channel, group).getCount();
        } catch (RuntimeException e) {
            return -1;
        }
    }

    @Override
    public Health health() {
        try {
            conn.sync().ping();
            return new Health(true, "PING answered");
        } catch (RuntimeException e) {
            return new Health(false, "PING failed (" + e.getClass().getSimpleName() + ")");
        }
    }

    @Override
    public synchronized void close() {
        synchronized (readers) {
            readers.forEach(StatefulRedisConnection::close);
        }
        if (conn != null) {
            conn.close();
            conn = null;
        }
        if (client != null) {
            client.shutdown(0, 1, TimeUnit.SECONDS);
        }
    }

    /**
     * Durable, shared idempotency: duplicates are detected across restarts and instances, and the claim is atomic (one Lua step), so
     * two instances that receive the same event at the same moment cannot both run its handler while the first holds its lease.
     * Keys and values are the ones the Node runtime writes (a completion is "1", a lease is "p:&lt;owner&gt;"), so Java and Node consumers of
     * one group share the same records. Connects on first use; a Redis failure is an exception, never "not seen".
     */
    public static final class Idempotency implements com.pso.dispatch.IdempotencyStore, AutoCloseable {
        private static final String CLAIM = "local v = redis.call('GET', KEYS[1]) if v == '1' then return 2 end if v and v ~= ARGV[1] then return 0 end "
            + "redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2]) return 1";
        private static final String RENEW = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end return 0";
        private static final String COMPLETE = "local v = redis.call('GET', KEYS[1]) if v and v ~= '1' and v ~= ARGV[1] then return 0 end "
            + "redis.call('SET', KEYS[1], '1', 'PX', ARGV[2]) return 1";
        private static final String RELEASE = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

        private long script(String script, String key, String owner, long millis) {
            byte[] a = ("p:" + owner).getBytes(java.nio.charset.StandardCharsets.UTF_8);
            byte[] b = String.valueOf(Math.max(1, millis)).getBytes(java.nio.charset.StandardCharsets.UTF_8);
            Long r = redis().sync().eval(script, io.lettuce.core.ScriptOutputType.INTEGER, new String[] {prefix + key}, a, b);
            return r == null ? 0 : r;
        }

        @Override
        public Claim claim(String key, String owner, long leaseMillis) {
            long r = script(CLAIM, key, owner, leaseMillis);
            return r == 2 ? Claim.DONE : r == 1 ? Claim.CLAIMED : Claim.BUSY;
        }

        @Override
        public boolean renew(String key, String owner, long leaseMillis) {
            return script(RENEW, key, owner, leaseMillis) == 1;
        }

        @Override
        public boolean complete(String key, String owner, long ttlMillis) {
            return script(COMPLETE, key, owner, ttlMillis) == 1;
        }

        @Override
        public void release(String key, String owner) {
            script(RELEASE, key, owner, 1);
        }

        private final String url;
        private final String prefix;
        private RedisClient client;
        private StatefulRedisConnection<String, byte[]> redis;

        public Idempotency(String url, String prefix) {
            this.url = url;
            this.prefix = prefix;
        }

        private synchronized StatefulRedisConnection<String, byte[]> redis() {
            if (redis == null) {
                try {
                    client = RedisClient.create(url);
                    redis = client.connect(CODEC);
                } catch (RuntimeException e) {
                    throw new DispatchException("PSO_DISPATCH_CONNECT", "cannot connect to Redis for idempotency (" + e.getClass().getSimpleName() + ")");
                }
            }
            return redis;
        }

        @Override
        public boolean has(String key) {
            return redis().sync().exists(prefix + key) == 1;
        }

        @Override
        public void add(String key, long ttlMillis) {
            redis().sync().set(prefix + key, new byte[] {'1'}, io.lettuce.core.SetArgs.Builder.px(ttlMillis));
        }

        @Override
        public synchronized void close() {
            if (redis != null) {
                redis.close();
                client.shutdown(0, 1, TimeUnit.SECONDS);
                redis = null;
            }
        }
    }

    // ------------------------------------------------------------------ BacklogProbe (backlog sampling, never on the message path)

    private static String text(Object o) {
        return o == null ? null : o instanceof byte[] b ? new String(b, java.nio.charset.StandardCharsets.UTF_8) : String.valueOf(o);
    }

    /** BacklogProbe: XINFO GROUPS {@code lag} (null when Redis cannot tell, e.g. after trimming) and {@code pending} of the group. */
    @Override
    public com.pso.dispatch.BacklogProbe.Backlog consumerBacklog(String channel, String group) {
        StatefulRedisConnection<String, byte[]> c = conn;
        if (c == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
        }
        for (Object g : c.sync().xinfoGroups(channel)) {
            if (!(g instanceof List<?> fields)) {
                continue;
            }
            Map<String, Object> o = new HashMap<>();
            for (int i = 0; i + 1 < fields.size(); i += 2) {
                o.put(text(fields.get(i)), fields.get(i + 1));
            }
            if (group.equals(text(o.get("name")))) {
                Object lag = o.get("lag");
                Object pending = o.get("pending");
                return new com.pso.dispatch.BacklogProbe.Backlog(lag == null || text(lag).isEmpty() ? null : Long.valueOf(text(lag)),
                    pending == null ? null : Long.valueOf(text(pending)));
            }
        }
        throw new DispatchException("PSO_DISPATCH_GROUP_MISSING", "the consumer group does not exist on the stream");
    }

    /** BacklogProbe: entries held in the dead-letter stream (0 when nothing was ever dead-lettered: the stream does not exist yet). */
    @Override
    public long deadLetterDepth(String deadLetterChannel) {
        StatefulRedisConnection<String, byte[]> c = conn;
        if (c == null) {
            throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected");
        }
        Long n = c.sync().xlen(deadLetterChannel);
        return n == null ? 0 : n;
    }
}
