using System.Globalization;
using System.Text.RegularExpressions;

namespace Pso.Dispatch;

/// <summary>
/// The retry policy of a consumer group. <c>inline</c> (the default): the handler is retried in process with back-off while the message
/// stays unacknowledged. <c>delayed</c>: each delivery runs the handler once; a failure hands the message to the broker's delay topology
/// for the next attempt (Redis ZSET + retry stream, RabbitMQ TTL queues, Kafka retry topics) and acknowledges the original.
/// </summary>
public sealed record DispatchRetryPolicy(string Mode, int MaxAttempts, IReadOnlyList<int> DelaysMs, int InitialDelayMs, int MaxDelayMs, double Multiplier, bool Enabled = true)
{
    public bool Delayed => Mode == DispatchRetry.Delayed;

    /// <summary>The delay (ms) after the failure of attempt <paramref name="n"/> (n &gt;= 1).</summary>
    public int DelayFor(int n)
    {
        n = Math.Max(1, n);
        if (DelaysMs.Count > 0) return DelaysMs[Math.Min(n - 1, DelaysMs.Count - 1)];
        var v = Math.Round(InitialDelayMs * Math.Pow(Multiplier, n - 1), MidpointRounding.AwayFromZero);
        return (int)Math.Min(MaxDelayMs, v);
    }

    /// <summary>The delays after attempts 1..maxAttempts-1 (empty when nothing is ever scheduled).</summary>
    public IReadOnlyList<int> DelaysAfterAttempt => !Enabled || MaxAttempts <= 1 ? [] : [.. Enumerable.Range(1, MaxAttempts - 1).Select(DelayFor)];

    /// <summary>The distinct delays, ascending: one broker queue / topic each.</summary>
    public IReadOnlyList<int> Tiers => [.. DelaysAfterAttempt.Distinct().Order()];
}

/// <summary>Headers, names, durations and validation of delayed redelivery: identical in every runtime (support/fixtures/contracts/dispatch/delayed-retry.json).</summary>
public static class DispatchRetry
{
    public const string Inline = "inline", Delayed = "delayed";
    public const string AttemptHeader = "x-pso-attempt", DueHeader = "x-pso-retry-due", GroupHeader = "x-pso-group", OriginalChannelHeader = "x-pso-original-channel";
    public const int MinDelayMs = 100, MaxDelayMs = 7 * 24 * 3600_000, MaxTiers = 10;
    private static readonly Regex Duration = new("^([0-9]+)(ms|s|m|h)\\z", RegexOptions.CultureInvariant);
    private static readonly Regex Decimal = new("^[0-9]+\\z", RegexOptions.CultureInvariant);

    /// <summary><c>&lt;int&gt;(ms|s|m|h)</c> in milliseconds; null when it is not a duration.</summary>
    public static long? ParseDuration(string? text)
    {
        var m = Duration.Match((text ?? "").Trim());
        if (!m.Success || !long.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var v)) return null;
        var unit = m.Groups[2].Value switch { "ms" => 1L, "s" => 1000L, "m" => 60_000L, _ => 3600_000L };
        return v > long.MaxValue / unit ? long.MaxValue : v * unit;
    }

    /// <summary>The configuration problems of a retry policy (empty when valid).</summary>
    public static List<string> Validate(string mode, IEnumerable<string> delays, int maxAttempts, int initialDelayMs, int maxDelayMs, double multiplier, string modeName = "retry mode", string delaysName = "retry delays")
    {
        var p = new List<string>();
        if (mode is not (Inline or Delayed)) p.Add($"{modeName} must be \"inline\" or \"delayed\" (got \"{mode}\")");
        var ms = new List<int>();
        foreach (var d in delays)
        {
            var v = ParseDuration(d);
            if (v is null) { p.Add($"{delaysName}: \"{d}\" is not a duration (<int>ms|s|m|h)"); continue; }
            if (v < MinDelayMs || v > MaxDelayMs) { p.Add($"{delaysName}: \"{d}\" must be between 100ms and 7 days"); continue; }
            ms.Add((int)v);
        }
        if (p.Count == 0 && mode == Delayed)
        {
            var tiers = new DispatchRetryPolicy(mode, maxAttempts, ms, initialDelayMs, maxDelayMs, multiplier).Tiers;
            if (tiers.Count > MaxTiers) p.Add($"{delaysName}: {tiers.Count} distinct delays; at most {MaxTiers} are allowed (one broker queue / topic each)");
            foreach (var t in tiers) if (t < MinDelayMs || t > MaxDelayMs) { p.Add($"{delaysName}: a retry delay of {t}ms is outside 100ms..7 days"); break; }
        }
        return p;
    }

    /// <summary>The attempt a delivery runs: <c>x-pso-attempt</c> when it is a decimal &gt;= 2 scheduled for this group, else 1; at most maxAttempts.</summary>
    public static int AttemptOf(IReadOnlyDictionary<string, string> headers, string group, int maxAttempts)
    {
        var n = 1;
        if (headers.TryGetValue(AttemptHeader, out var raw) && Decimal.IsMatch(raw) && headers.TryGetValue(GroupHeader, out var g) && g == group)
        {
            var v = long.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed) ? parsed : long.MaxValue; // overflow: huge
            if (v >= 2) n = (int)Math.Min(v, int.MaxValue);
        }
        return Math.Max(1, Math.Min(n, Math.Max(1, maxAttempts)));
    }

    private static bool Dropped(string name) =>
        name == "x-death" || name.StartsWith("x-first-death-", StringComparison.Ordinal) || name.StartsWith("x-last-death-", StringComparison.Ordinal);

    /// <summary>The headers of a scheduled retry: the original ones (minus RabbitMQ's x-death*) with attempt, due time, group and channel set.</summary>
    public static Dictionary<string, string> RetryHeaders(IReadOnlyDictionary<string, string> original, string channel, string group, int nextAttempt, long dueMs)
    {
        var h = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (k, v) in original) if (!Dropped(k)) h[k] = v;
        h[AttemptHeader] = nextAttempt.ToString(CultureInfo.InvariantCulture);
        h[DueHeader] = dueMs.ToString(CultureInfo.InvariantCulture);
        h[GroupHeader] = group;
        h[OriginalChannelHeader] = channel;
        return h;
    }

    /// <summary>The due time of a scheduled retry (epoch ms), null when absent or not a number.</summary>
    public static long? DueOf(IReadOnlyDictionary<string, string> headers) =>
        headers.TryGetValue(DueHeader, out var v) && long.TryParse(v, NumberStyles.None, CultureInfo.InvariantCulture, out var due) ? due : null;

    public static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    // broker topology: the same names in every runtime (a group may move between runtimes)
    public static string RedisDelayedKey(string channel, string group) => $"{channel}:retry:{group}:delayed";
    public static string RedisRetryStream(string channel, string group) => $"{channel}:retry:{group}";
    public static string RabbitMqQueue(string prefix, string channel, string group) => $"{prefix}{channel}.{group}";
    public static string RabbitMqRetryQueue(string prefix, string channel, string group, int delayMs) => $"{prefix}{channel}.{group}.retry.{delayMs.ToString(CultureInfo.InvariantCulture)}";
    public static string KafkaRetryTopic(string channel, string group, int delayMs) => $"{channel}.{group}.retry-{delayMs.ToString(CultureInfo.InvariantCulture)}ms";
    public static string KafkaRetryGroup(string group) => $"{group}.retry";
}

/// <summary>A transport that can schedule a delivery for later (broker-side). Adapters without it refuse <c>retry mode = delayed</c>.</summary>
public interface IDelayedRetryAdapter
{
}
