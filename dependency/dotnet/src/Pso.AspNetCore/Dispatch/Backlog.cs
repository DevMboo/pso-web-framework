using System.Diagnostics.Metrics;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Pso.Observability;

namespace Pso.Dispatch;

/// <summary>What the broker says about one consumer group of a channel (null = the broker could not tell).</summary>
public readonly record struct ConsumerBacklogReading(long? Lag, long? Pending);

/// <summary>
/// Consumer lag and dead-letter depth, read from the broker itself (never estimated from the runtime's own counters). A transport that can
/// answer implements this probe; the <see cref="BacklogSampler"/> asks it in the background, never on the message path.
/// <list type="bullet">
/// <item>lag: messages of the channel the group has not received yet. Redis: XINFO GROUPS <c>lag</c> (null when Redis cannot tell);
/// RabbitMQ: the ready messages of the group's queue; Kafka: end offset minus committed offset, summed over the partitions (a partition
/// with no commit counts from its first retained offset)</item>
/// <item>pending: delivered and not acknowledged yet: Redis only (XINFO GROUPS <c>pending</c>); null elsewhere</item>
/// <item>depth: messages held in <c>&lt;channel&gt;.dlq</c> (0 when it does not exist yet: nothing was dead-lettered)</item>
/// </list>
/// </summary>
public interface IDispatchBacklogProbe
{
    Task<ConsumerBacklogReading> ConsumerBacklogAsync(string channel, string group, CancellationToken ct);
    Task<long> DeadLetterDepthAsync(string deadLetterChannel, CancellationToken ct);
}

public sealed record ConsumerBacklog(string Channel, string Group, long? Lag, long? Pending, string? Error = null);
public sealed record DeadLetterDepth(string Channel, string DeadLetterChannel, long? Depth, string? Error = null);
public sealed record BacklogSnapshot(string Provider, DateTimeOffset SampledAt, long DurationMs, int IntervalMs, IReadOnlyList<ConsumerBacklog> Consumers, IReadOnlyList<DeadLetterDepth> DeadLetters);

/// <summary>
/// Background sampling of the backlog: PSO_DISPATCH_BACKLOG_INTERVAL (default 15s; 0s = off; otherwise 1s..1h) and
/// PSO_DISPATCH_BACKLOG_TIMEOUT, the deadline of each broker question (default min(2s, interval); 100ms..30s and not longer than the interval).
/// </summary>
public sealed record BacklogSettings(int IntervalMs, int TimeoutMs)
{
    public static readonly BacklogSettings Default = new(15_000, 2_000);
    public bool Enabled => IntervalMs > 0;

    public static BacklogSettings Load(Func<string, string> get, List<string> problems, string intervalName = "PSO_DISPATCH_BACKLOG_INTERVAL", string timeoutName = "PSO_DISPATCH_BACKLOG_TIMEOUT")
    {
        var intervalRaw = get(intervalName).Trim();
        var timeoutRaw = get(timeoutName).Trim();
        long interval = Default.IntervalMs;
        if (intervalRaw.Length > 0)
        {
            if (DispatchRetry.ParseDuration(intervalRaw) is not long v) { problems.Add($"{intervalName}: \"{intervalRaw}\" is not a duration (<int>ms|s|m|h)"); return Default; }
            interval = v;
        }
        if (interval != 0 && interval is < 1000 or > 3_600_000) { problems.Add($"{intervalName} must be 0s (off) or between 1s and 1h"); return Default; }
        long timeout = interval > 0 ? Math.Min(2000, interval) : 2000;
        if (timeoutRaw.Length > 0)
        {
            if (DispatchRetry.ParseDuration(timeoutRaw) is not long v) { problems.Add($"{timeoutName}: \"{timeoutRaw}\" is not a duration (<int>ms|s|m|h)"); return Default; }
            timeout = v;
        }
        if (interval != 0 && (timeout < 100 || timeout > Math.Min(30_000, interval))) { problems.Add($"{timeoutName} must be between 100ms and 30s and not longer than {intervalName}"); return Default; }
        return new BacklogSettings((int)interval, (int)timeout);
    }
}

/// <summary>
/// Asks the broker for the backlog of every (channel, group) this service consumes and the depth of each channel's dead-letter channel,
/// now and then every interval. Every broker question has a deadline; a tick is skipped while a question of an earlier tick is still
/// unanswered (an unreachable broker never piles up requests); a value that could not be read is null with a short reason (the error
/// code or exception type, never its message, which can carry an address), never a zero.
/// </summary>
public sealed class BacklogSampler : IAsyncDisposable
{
    private readonly IDispatchBacklogProbe _probe;
    private readonly string _provider;
    private readonly IReadOnlyList<(string Channel, string Group)> _targets;
    private readonly IReadOnlyList<string> _deadLetters;
    private readonly BacklogSettings _settings;
    private readonly CancellationTokenSource _stop = new();
    private readonly object _gate = new();
    private Task? _timer;
    private Task<BacklogSnapshot?>? _running;
    private BacklogSnapshot? _last;
    private int _outstanding;
    private int _disposed;
    private volatile bool _stopped;

    public BacklogSampler(IDispatchBacklogProbe probe, string provider, IEnumerable<(string Channel, string Group)> targets, BacklogSettings settings, bool deadLetter = true)
    {
        _probe = probe; _provider = provider; _settings = settings;
        _targets = [.. targets.Distinct()];
        _deadLetters = deadLetter ? [.. _targets.Select(t => t.Channel).Distinct(StringComparer.Ordinal)] : [];
    }

    /// <summary>The last complete sample; null before the first one finished.</summary>
    public BacklogSnapshot? Snapshot => Volatile.Read(ref _last);

    /// <summary>Samples now (in the background) and then every interval.</summary>
    public void Start()
    {
        lock (_gate)
        {
            if (_timer is not null || _stopped) return;
            // a service that only publishes consumes nothing here: nothing to ask the broker, and that is a complete answer
            if (_targets.Count == 0) { Volatile.Write(ref _last, new BacklogSnapshot(_provider, DateTimeOffset.UtcNow, 0, _settings.IntervalMs, [], [])); _timer = Task.CompletedTask; return; }
            _timer = Task.Run(async () =>
            {
                using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(_settings.IntervalMs));
                _ = SampleNowAsync();
                try { while (await timer.WaitForNextTickAsync(_stop.Token)) _ = SampleNowAsync(); }
                catch (OperationCanceledException) { }
            });
        }
    }

    /// <summary>One sample now (also what the timer runs); null when skipped because the broker has not answered an earlier one.</summary>
    public Task<BacklogSnapshot?> SampleNowAsync()
    {
        lock (_gate)
        {
            if (_running is not null) return _running;
            if (Volatile.Read(ref _outstanding) > 0 || _stopped) return Task.FromResult<BacklogSnapshot?>(null);
            var t = SampleAsync();
            _running = t;
            _ = t.ContinueWith(_ => { lock (_gate) _running = null; }, CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            return t;
        }
    }

    private async Task<T> Ask<T>(Func<Task<T>> op)
    {
        Interlocked.Increment(ref _outstanding);
        var t = Task.Run(op); // a transport whose client blocks (Kafka metadata) never holds the timer
        _ = t.ContinueWith(_ => Interlocked.Decrement(ref _outstanding), CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        return await t.WaitAsync(TimeSpan.FromMilliseconds(_settings.TimeoutMs));
    }

    internal static string ReasonOf(Exception e) => e switch
    {
        TimeoutException => "timeout",
        DispatchException d => d.Code,
        AggregateException { InnerException: Exception i } => ReasonOf(i),
        _ => e.GetType().Name,
    };

    private async Task<BacklogSnapshot?> SampleAsync()
    {
        await Task.Yield();
        var t0 = DateTimeOffset.UtcNow;
        var consumers = Task.WhenAll(_targets.Select(async t =>
        {
            try { var r = await Ask(() => _probe.ConsumerBacklogAsync(t.Channel, t.Group, CancellationToken.None)); return new ConsumerBacklog(t.Channel, t.Group, r.Lag, r.Pending); }
            catch (Exception e) { return new ConsumerBacklog(t.Channel, t.Group, null, null, ReasonOf(e)); }
        }));
        var deadLetters = Task.WhenAll(_deadLetters.Select(async c =>
        {
            var dlq = $"{c}.dlq";
            try { return new DeadLetterDepth(c, dlq, await Ask(() => _probe.DeadLetterDepthAsync(dlq, CancellationToken.None))); }
            catch (Exception e) { return new DeadLetterDepth(c, dlq, null, ReasonOf(e)); }
        }));
        var (c, d) = (await consumers, await deadLetters);
        var now = DateTimeOffset.UtcNow;
        var snap = new BacklogSnapshot(_provider, now, (long)(now - t0).TotalMilliseconds, _settings.IntervalMs, c, d);
        if (!_stopped) Volatile.Write(ref _last, snap);
        return snap;
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
        _stopped = true;
        await _stop.CancelAsync();
        Task? timer;
        lock (_gate) timer = _timer;
        if (timer is not null) await timer;
        _stop.Dispose();
    }
}

/// <summary>
/// The backlog of the running Dispatch runtime: started after Dispatch (it needs the connected transport), sampled in the background,
/// exposed on /metrics (<c>pso_dispatch_consumer_lag</c>, <c>pso_dispatch_consumer_pending</c>, <c>pso_dispatch_dead_letter_depth</c>) and as
/// the gauges <c>pso.dispatch.consumer_lag</c>, <c>pso.dispatch.consumer_pending</c>, <c>pso.dispatch.dead_letter_depth</c> of the meter
/// <c>Pso.Dispatch</c>. Absent when the transport has no probe or PSO_DISPATCH_BACKLOG_INTERVAL=0s.
/// </summary>
public sealed class DispatchBacklog(DispatchRuntime rt, PsoSettings settings, PsoMetrics metrics) : IHostedService, IAsyncDisposable
{
    public const string MeterName = "Pso.Dispatch";
    private BacklogSampler? _sampler;
    private Meter? _meter;

    /// <summary>The last broker sample; null when not measured (transport without a probe) or before the first sample finished.</summary>
    public BacklogSnapshot? Snapshot => _sampler?.Snapshot;
    public BacklogSampler? Sampler => _sampler;

    public Task StartAsync(CancellationToken ct)
    {
        if (rt.Adapter is not IDispatchBacklogProbe probe) return Task.CompletedTask;
        var targets = rt.Consumers.Select(c => (Channel: rt.Registry.Get(c.Type)?.Channel, c.Group)).Where(t => t.Channel is not null).Select(t => (t.Channel!, t.Group));
        _sampler = new BacklogSampler(probe, rt.Adapter.Provider, targets, settings.Dispatch.Backlog, settings.Dispatch.DeadLetter);
        var sampler = _sampler;
        metrics.AddTypedGauges("pso_dispatch_consumer_lag", () => (sampler.Snapshot?.Consumers ?? []).Where(c => c.Lag is not null).Select(c => (new[] { ("channel", c.Channel), ("group", c.Group) }, (double)c.Lag!.Value)));
        metrics.AddTypedGauges("pso_dispatch_consumer_pending", () => (sampler.Snapshot?.Consumers ?? []).Where(c => c.Pending is not null).Select(c => (new[] { ("channel", c.Channel), ("group", c.Group) }, (double)c.Pending!.Value)));
        metrics.AddTypedGauges("pso_dispatch_dead_letter_depth", () => (sampler.Snapshot?.DeadLetters ?? []).Where(d => d.Depth is not null).Select(d => (new[] { ("channel", d.DeadLetterChannel) }, (double)d.Depth!.Value)));
        // OpenTelemetry names (a MeterProvider that adds the meter "Pso.Dispatch" exports them); a null value is no data point, never a zero
        _meter = new Meter(MeterName, "0.3.0");
        _meter.CreateObservableGauge("pso.dispatch.consumer_lag", () => (sampler.Snapshot?.Consumers ?? []).Where(c => c.Lag is not null)
            .Select(c => new Measurement<long>(c.Lag!.Value, new KeyValuePair<string, object?>("messaging.destination.name", c.Channel), new KeyValuePair<string, object?>("messaging.consumer.group.name", c.Group))),
            "{message}", "Messages of the channel the consumer group has not received yet (read from the broker)");
        _meter.CreateObservableGauge("pso.dispatch.consumer_pending", () => (sampler.Snapshot?.Consumers ?? []).Where(c => c.Pending is not null)
            .Select(c => new Measurement<long>(c.Pending!.Value, new KeyValuePair<string, object?>("messaging.destination.name", c.Channel), new KeyValuePair<string, object?>("messaging.consumer.group.name", c.Group))),
            "{message}", "Messages delivered to the consumer group and not acknowledged yet (Redis Streams only)");
        _meter.CreateObservableGauge("pso.dispatch.dead_letter_depth", () => (sampler.Snapshot?.DeadLetters ?? []).Where(d => d.Depth is not null)
            .Select(d => new Measurement<long>(d.Depth!.Value, new KeyValuePair<string, object?>("messaging.destination.name", d.DeadLetterChannel))),
            "{message}", "Messages held in the dead-letter channel (read from the broker)");
        _sampler.Start();
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken ct)
    {
        if (_sampler is not null) await _sampler.DisposeAsync();
    }

    public async ValueTask DisposeAsync()
    {
        if (_sampler is not null) await _sampler.DisposeAsync();
        _meter?.Dispose();
    }
}

public static class DispatchBacklogExtensions
{
    /// <summary>Registers the backlog sampler after the Dispatch hosted service (hosted services start in registration order).</summary>
    internal static IServiceCollection AddPsoDispatchBacklog(this IServiceCollection services, PsoSettings s)
    {
        if (!s.Dispatch.Enabled || !s.Dispatch.Backlog.Enabled) return services;
        services.AddSingleton<DispatchBacklog>();
        services.AddHostedService(sp => sp.GetRequiredService<DispatchBacklog>());
        return services;
    }
}
