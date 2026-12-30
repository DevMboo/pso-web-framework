using System.Collections.Concurrent;
using System.Threading.Channels;

namespace Pso.Dispatch;

/// <summary>One received message; acknowledged only after it was handled or dead-lettered.</summary>
/// <param name="RetryLater">delayed redelivery (only when the subscription has retry tiers): hands the message, with the given headers, to the
/// broker's delay topology for (delay ms) and, only after the broker accepted it, acknowledges the original; throws when scheduling failed</param>
public sealed record Delivery(string Channel, byte[] Body, IReadOnlyDictionary<string, string> Headers, Func<Task> Ack, Func<Task> Nack,
    Func<int, IReadOnlyDictionary<string, string>, Task>? RetryLater = null);

/// <param name="RetryTiers">the delays (ms) of delayed redelivery, one broker queue / topic each; empty = inline retries (nothing is declared)</param>
/// <param name="OnWarning">what an operator must know about the subscription itself (a consumer group that was lost and created again)</param>
public sealed record Subscription(string Channel, string Group, int Concurrency, int BatchSize, Func<Delivery, Task> OnMessage, IReadOnlyList<int>? RetryTiers = null, Action<string>? OnWarning = null);

public sealed record PublishResult(string Id, string Channel, string Provider, string Acknowledgement, string? Position = null);

public sealed record DispatchHealth(bool Up, string Detail);

/// <summary>A broker transport (Redis Streams, RabbitMQ, Kafka): the same topology and headers in every runtime.</summary>
public interface IDispatchAdapter : IAsyncDisposable
{
    string Provider { get; }
    Task ConnectAsync(CancellationToken ct);
    /// <param name="routingKey">RabbitMQ routing key (the event type; "dead" for dead letters); ignored by the other transports</param>
    Task<PublishResult> PublishRawAsync(string channel, byte[] body, string? key, IReadOnlyDictionary<string, string>? headers, string? id, string? routingKey, CancellationToken ct);
    Task<IAsyncDisposable> SubscribeAsync(Subscription s, CancellationToken ct);
    Task<DispatchHealth> HealthAsync(CancellationToken ct);
}

public enum ClaimResult { Claimed, Busy, Done }

/// <summary>Atomic claims on <c>&lt;group&gt;:&lt;event id&gt;</c>: a lease renewed while the handler runs, then a completion record.</summary>
public interface IIdempotencyStore
{
    Task<ClaimResult> ClaimAsync(string key, string owner, int leaseMs);
    Task<bool> RenewAsync(string key, string owner, int leaseMs);
    Task<bool> CompleteAsync(string key, string owner, long ttlMs);
    Task ReleaseAsync(string key, string owner);
}

/// <summary>One process only, forgotten on restart: tests and development (refused in production by the settings).</summary>
public sealed class MemoryIdempotencyStore : IIdempotencyStore
{
    private readonly ConcurrentDictionary<string, (string V, DateTime Until)> _v = new(StringComparer.Ordinal);
    private readonly object _lock = new();

    private string? Get(string key)
    {
        if (!_v.TryGetValue(key, out var e)) return null;
        if (e.Until <= DateTime.UtcNow) { _v.TryRemove(key, out _); return null; }
        return e.V;
    }

    public Task<ClaimResult> ClaimAsync(string key, string owner, int leaseMs)
    {
        lock (_lock)
        {
            var v = Get(key);
            if (v == "1") return Task.FromResult(ClaimResult.Done);
            if (v is not null && v != "p:" + owner) return Task.FromResult(ClaimResult.Busy);
            _v[key] = ("p:" + owner, DateTime.UtcNow.AddMilliseconds(leaseMs));
            return Task.FromResult(ClaimResult.Claimed);
        }
    }

    public Task<bool> RenewAsync(string key, string owner, int leaseMs)
    {
        lock (_lock)
        {
            if (Get(key) != "p:" + owner) return Task.FromResult(false);
            _v[key] = ("p:" + owner, DateTime.UtcNow.AddMilliseconds(leaseMs));
            return Task.FromResult(true);
        }
    }

    public Task<bool> CompleteAsync(string key, string owner, long ttlMs)
    {
        lock (_lock)
        {
            var v = Get(key);
            if (v is not null && v != "1" && v != "p:" + owner) return Task.FromResult(false);
            _v[key] = ("1", DateTime.UtcNow.AddMilliseconds(ttlMs));
            return Task.FromResult(true);
        }
    }

    public Task ReleaseAsync(string key, string owner)
    {
        lock (_lock) { if (Get(key) == "p:" + owner) _v.TryRemove(key, out _); }
        return Task.CompletedTask;
    }
}

/// <summary>In-process transport for tests and local work without a broker (refused in production).</summary>
public sealed class MemoryAdapter : IDispatchAdapter, IDelayedRetryAdapter
{
    private readonly ConcurrentDictionary<(string Channel, string Group), Channel<(byte[] Body, Dictionary<string, string> Headers)>> _queues = new();
    private readonly List<CancellationTokenSource> _loops = [];
    public string Provider => "memory";
    public ConcurrentQueue<(string Channel, byte[] Body, IReadOnlyDictionary<string, string> Headers)> Published { get; } = new();

    public Task ConnectAsync(CancellationToken ct) => Task.CompletedTask;

    public Task<PublishResult> PublishRawAsync(string channel, byte[] body, string? key, IReadOnlyDictionary<string, string>? headers, string? id, string? routingKey, CancellationToken ct)
    {
        var h = new Dictionary<string, string>(headers ?? new Dictionary<string, string>());
        Published.Enqueue((channel, body, h));
        foreach (var ((c, _), q) in _queues) if (c == channel) q.Writer.TryWrite((body, h));
        return Task.FromResult(new PublishResult(id ?? Guid.NewGuid().ToString(), channel, "memory", "in process memory: lost when the process ends (tests only)"));
    }

    public Task<IAsyncDisposable> SubscribeAsync(Subscription s, CancellationToken ct)
    {
        var q = _queues.GetOrAdd((s.Channel, s.Group), _ => System.Threading.Channels.Channel.CreateUnbounded<(byte[], Dictionary<string, string>)>());
        var cts = new CancellationTokenSource();
        _loops.Add(cts);
        var gate = new SemaphoreSlim(Math.Max(1, s.Concurrency));
        _ = Task.Run(async () =>
        {
            try
            {
                await foreach (var (body, h) in q.Reader.ReadAllAsync(cts.Token))
                {
                    await gate.WaitAsync(cts.Token);
                    _ = Task.Run(async () =>
                    {
                        try
                        {
                            await s.OnMessage(new Delivery(s.Channel, body, h, () => Task.CompletedTask, async () => { await Task.Delay(50); q.Writer.TryWrite((body, h)); },
                                // in-process delay (this transport is lost with the process anyway): the message comes back to this group only
                                s.RetryTiers is { Count: > 0 } ? (delay, headers) => { var next = new Dictionary<string, string>(headers); _ = Task.Delay(delay).ContinueWith(_ => q.Writer.TryWrite((body, next)), TaskScheduler.Default); return Task.CompletedTask; } : null));
                        }
                        finally { gate.Release(); }
                    });
                }
            }
            catch (OperationCanceledException) { }
        });
        return Task.FromResult<IAsyncDisposable>(new Stop(cts));
    }

    public Task<DispatchHealth> HealthAsync(CancellationToken ct) => Task.FromResult(new DispatchHealth(true, "in-process memory transport"));

    public ValueTask DisposeAsync()
    {
        foreach (var c in _loops) c.Cancel();
        return ValueTask.CompletedTask;
    }

    private sealed class Stop(CancellationTokenSource cts) : IAsyncDisposable
    {
        public ValueTask DisposeAsync() { cts.Cancel(); return ValueTask.CompletedTask; }
    }
}
