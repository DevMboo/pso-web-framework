package com.pso.dispatch;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Broker-side delayed redelivery ({@code pso.dispatch.retry.mode=delayed}): the schedule, the retry headers, the attempt of a delivery and
 * the broker topology names. Every runtime computes exactly these values (shared fixture
 * {@code support/fixtures/contracts/dispatch/delayed-retry.json}), so a consumer group may move between runtimes.
 */
public final class DelayedRetry {

    private DelayedRetry() {
    }

    public static final String INLINE = "inline";
    public static final String DELAYED = "delayed";

    /** the attempt the scheduled redelivery runs (2..maxAttempts) */
    public static final String ATTEMPT = "x-pso-attempt";
    /** epoch milliseconds at which the scheduled redelivery may run */
    public static final String DUE = "x-pso-retry-due";
    public static final String GROUP = "x-pso-group";
    public static final String ORIGINAL_CHANNEL = "x-pso-original-channel";

    public static final long MIN_DELAY_MILLIS = 100;
    public static final long MAX_DELAY_MILLIS = 7L * 24 * 3600_000;
    public static final int MAX_TIERS = 10;

    private static final Pattern DURATION = Pattern.compile("^(\\d+)(ms|s|m|h)$");
    private static final Pattern DECIMAL = Pattern.compile("^\\d+$");

    /** {@code <int>(ms|s|m|h)} in milliseconds; anything else is a {@code PSO_DISPATCH_RETRY} error. */
    public static long parseDuration(String text) {
        Matcher m = text == null ? null : DURATION.matcher(text.trim());
        if (m == null || !m.matches()) {
            throw new DispatchException("PSO_DISPATCH_RETRY", "retry.delays: \"" + text + "\" is not a duration (<int>ms|s|m|h, e.g. 5s)");
        }
        long n;
        try {
            n = Long.parseLong(m.group(1));
        } catch (NumberFormatException e) {
            throw new DispatchException("PSO_DISPATCH_RETRY", "retry.delays: \"" + text + "\" is out of range");
        }
        long unit = switch (m.group(2)) {
            case "ms" -> 1;
            case "s" -> 1000;
            case "m" -> 60_000;
            default -> 3600_000;
        };
        if (n > Long.MAX_VALUE / unit) {
            throw new DispatchException("PSO_DISPATCH_RETRY", "retry.delays: \"" + text + "\" is out of range");
        }
        return n * unit;
    }

    /** The mode, normalized; {@code null} or blank is inline. */
    public static String mode(String mode) {
        String m = mode == null || mode.isBlank() ? INLINE : mode.trim().toLowerCase(java.util.Locale.ROOT);
        if (!m.equals(INLINE) && !m.equals(DELAYED)) {
            throw new DispatchException("PSO_DISPATCH_RETRY", "retry.mode must be \"inline\" or \"delayed\", not \"" + mode + "\"");
        }
        return m;
    }

    /**
     * Checks a retry policy; a {@code PSO_DISPATCH_RETRY} error otherwise: the mode, every explicit delay within 100 ms .. 7 days and, in
     * delayed mode, at most {@value #MAX_TIERS} distinct delays (each one is a queue / topic on the broker).
     */
    public static void validate(String mode, List<Long> delays, boolean enabled, int maxAttempts, long initialDelay, long maxDelay, double multiplier) {
        String m = mode(mode);
        for (Long d : delays == null ? List.<Long>of() : delays) {
            if (d == null || d < MIN_DELAY_MILLIS || d > MAX_DELAY_MILLIS) {
                throw new DispatchException("PSO_DISPATCH_RETRY", "retry.delays: every delay must be between 100ms and 7 days (168h), not " + d + " ms");
            }
        }
        if (m.equals(DELAYED)) {
            int n = tiers(delays, enabled, maxAttempts, initialDelay, maxDelay, multiplier).size();
            if (n > MAX_TIERS) {
                throw new DispatchException("PSO_DISPATCH_RETRY", "retry: " + n + " distinct delays; delayed mode allows at most " + MAX_TIERS + " (each is a queue or topic on the broker)");
            }
        }
    }

    /** The delay after the failure of attempt {@code n} (n >= 1), in milliseconds. */
    public static long delayFor(int n, List<Long> delays, long initialDelay, long maxDelay, double multiplier) {
        if (delays != null && !delays.isEmpty()) {
            return delays.get(Math.min(Math.max(n, 1) - 1, delays.size() - 1));
        }
        return Math.min(maxDelay, Math.round(initialDelay * Math.pow(multiplier, Math.max(n, 1) - 1)));
    }

    /** The distinct values of delayFor(1..maxAttempts-1), ascending; empty when retry is disabled or there is a single attempt. */
    public static List<Long> tiers(List<Long> delays, boolean enabled, int maxAttempts, long initialDelay, long maxDelay, double multiplier) {
        TreeSet<Long> t = new TreeSet<>();
        if (enabled) {
            for (int n = 1; n < maxAttempts; n++) {
                t.add(delayFor(n, delays, initialDelay, maxDelay, multiplier));
            }
        }
        return List.copyOf(t);
    }

    /**
     * The attempt of a delivery: {@code x-pso-attempt} when it is a decimal integer >= 2 and {@code x-pso-group} is this group, otherwise
     * 1; never above maxAttempts (a lowered maxAttempts still gives the message one final attempt).
     */
    public static int attempt(Map<String, String> headers, String group, int maxAttempts) {
        int n = 1;
        if (headers != null) {
            String a = headers.get(ATTEMPT);
            if (a != null && DECIMAL.matcher(a).matches() && group != null && group.equals(headers.get(GROUP))) {
                try {
                    n = Math.max(1, Integer.parseInt(a));
                } catch (NumberFormatException e) {
                    n = Integer.MAX_VALUE; // a huge decimal: capped below
                }
            }
        }
        return Math.max(1, Math.min(n, Math.max(1, maxAttempts)));
    }

    /**
     * The headers of a scheduled retry: every header of the original delivery except RabbitMQ's own {@code x-death},
     * {@code x-first-death-*}, {@code x-last-death-*}, then attempt, due time, group and original channel.
     */
    public static Map<String, String> retryHeaders(Map<String, String> original, String channel, String group, int nextAttempt, long nowMillis, long delayMillis) {
        Map<String, String> h = new LinkedHashMap<>();
        if (original != null) {
            original.forEach((k, v) -> {
                if (k != null && v != null && !k.equals("x-death") && !k.startsWith("x-first-death-") && !k.startsWith("x-last-death-")) {
                    h.put(k, v);
                }
            });
        }
        h.put(ATTEMPT, String.valueOf(nextAttempt));
        h.put(DUE, String.valueOf(nowMillis + delayMillis));
        h.put(GROUP, group);
        h.put(ORIGINAL_CHANNEL, channel);
        return h;
    }

    /** The due time of a scheduled retry ({@code x-pso-retry-due}), or 0 when absent / unreadable (due now). */
    public static long due(Map<String, String> headers) {
        String v = headers == null ? null : headers.get(DUE);
        if (v == null || !DECIMAL.matcher(v).matches()) {
            return 0;
        }
        try {
            return Long.parseLong(v);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    // ------------------------------------------------------------------ topology names (identical in every runtime)

    /** Redis: the ZSET of scheduled retries (score = due epoch ms). */
    public static String redisDelayedKey(String channel, String group) {
        return channel + ":retry:" + group + ":delayed";
    }

    /** Redis: the stream the due retries are moved to; consumer group = the group. */
    public static String redisRetryStream(String channel, String group) {
        return channel + ":retry:" + group;
    }

    /** RabbitMQ: the group's main queue. */
    public static String rabbitQueue(String prefix, String channel, String group) {
        return prefix + channel + "." + group;
    }

    /** RabbitMQ: the TTL queue of one tier; it dead-letters into the group's main queue through the default exchange. */
    public static String rabbitRetryQueue(String prefix, String channel, String group, long delayMillis) {
        return rabbitQueue(prefix, channel, group) + ".retry." + delayMillis;
    }

    /** Kafka: the topic of one tier. */
    public static String kafkaRetryTopic(String channel, String group, long delayMillis) {
        return channel + "." + group + ".retry-" + delayMillis + "ms";
    }

    /** Kafka: the consumer group reading the tier topics. */
    public static String kafkaRetryGroup(String group) {
        return group + ".retry";
    }

    /** Explicit delays given as text ({@code 5s,30s,5m} or a list), in milliseconds. */
    public static List<Long> parseDelays(List<String> texts) {
        List<Long> out = new ArrayList<>();
        if (texts != null) {
            for (String t : texts) {
                out.add(parseDuration(t));
            }
        }
        return out;
    }
}
