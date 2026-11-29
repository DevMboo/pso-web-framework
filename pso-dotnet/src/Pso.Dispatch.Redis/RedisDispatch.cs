using StackExchange.Redis;

namespace Pso.Dispatch.Redis;

/// <summary>
/// Redis Streams (never Pub/Sub), entry fields <c>envelope</c>, <c>key</c>, <c>h:&lt;header&gt;</c>: XADD with approximate MAXLEN, consumer
/// groups, XREADGROUP, XACK only after processing, XAUTOCLAIM of entries left pending by a crashed consumer.
/// </summary>
public sealed class RedisStreamsAdapter(string url, int maxLength = 100_000, int minIdleMs = 60_000, int pollMs = 200) : IDispatchAdapter
{
    public const string Ack = "XADD acknowledged by Redis: in memory, durable only if the server persists (AOF) or replicates";
    private ConnectionMultiplexer? _mux;
    private readonly List<CancellationTokenSource> _loops = [];
    private readonly string _consumer = $"c-{Environment.ProcessId}-{Guid.NewGuid().ToString("N")[..8]}";
    public string Provider => "redis";

    internal static ConfigurationOptions Options(string url)
    {
        var u = new Uri(url);
        var o = new ConfigurationOptions { AbortOnConnectFail = false, ConnectTimeout = 5000, SyncTimeout = 5000, Ssl = u.Scheme == "rediss" };
        o.EndPoints.Add(u.Host, u.Port > 0 ? u.Port : 6379);
        if (!string.IsNullOrEmpty(u.UserInfo))
        {
            var parts = Uri.UnescapeDataString(u.UserInfo).Split(':', 2);
            if (parts.Length == 2) { if (parts[0].Length > 0) o.User = parts[0]; o.Password = parts[1]; }
            else o.Password = parts[0];
        }
        return o;
    }

    public async Task ConnectAsync(CancellationToken ct)
    {
        try
        {
            _mux = await ConnectionMultiplexer.ConnectAsync(Options(url));
            await _mux.GetDatabase().PingAsync();
        }
        catch (Exception ex) { throw new DispatchException("PSO_DISPATCH_CONNECT", $"cannot connect to Redis ({ex.GetType().Name})", ex); }
    }

    private IDatabase Db => (_mux ?? throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Redis adapter is not connected")).GetDatabase();

    public async Task<PublishResult> PublishRawAsync(string channel, byte[] body, string? key, IReadOnlyDictionary<string, string>? headers, string? id, string? routingKey, CancellationToken ct)
    {
        var fields = new List<NameValueEntry> { new("envelope", body) };
        if (key is not null) fields.Add(new("key", key));
        foreach (var (k, v) in headers ?? new Dictionary<string, string>()) fields.Add(new($"h:{k}", v));
        var pos = await Db.StreamAddAsync(channel, [.. fields], maxLength: maxLength, useApproximateMaxLength: true);
        return new PublishResult(id ?? pos.ToString(), channel, "redis", Ack, pos.ToString());
    }

    public async Task<IAsyncDisposable> SubscribeAsync(Subscription s, CancellationToken ct)
    {
        try { await Db.StreamCreateConsumerGroupAsync(s.Channel, s.Group, "0", createStream: true); }
        catch (RedisServerException ex) when (ex.Message.Contains("BUSYGROUP", StringComparison.Ordinal)) { }
        var cts = new CancellationTokenSource();
        _loops.Add(cts);
        var inFlight = 0;
        var lastClaim = DateTime.MinValue;
        async Task Run(StreamEntry e)
        {
            Interlocked.Increment(ref inFlight);
            var fields = e.Values.ToDictionary(v => v.Name.ToString(), v => v.Value);
            var headers = fields.Where(kv => kv.Key.StartsWith("h:", StringComparison.Ordinal)).ToDictionary(kv => kv.Key[2..], kv => kv.Value.ToString());
            var body = fields.TryGetValue("envelope", out var b) ? (byte[])b! : [];
            var d = new Delivery(s.Channel, body, headers,
                async () => { await Db.StreamAcknowledgeAsync(s.Channel, s.Group, e.Id); Interlocked.Decrement(ref inFlight); },
                () => { Interlocked.Decrement(ref inFlight); return Task.CompletedTask; }); // stays pending: reclaimed after min-idle
            try { await s.OnMessage(d); } catch { await d.Nack(); }
        }
        var loop = Task.Run(async () =>
        {
            while (!cts.IsCancellationRequested)
            {
                try
                {
                    var free = s.Concurrency - Volatile.Read(ref inFlight);
                    if (free <= 0) { await Task.Delay(10, cts.Token); continue; }
                    var count = Math.Min(free, s.BatchSize);
                    if ((DateTime.UtcNow - lastClaim).TotalMilliseconds > Math.Max(500, minIdleMs / 2))
                    {
                        lastClaim = DateTime.UtcNow;
                        var claimed = await Db.StreamAutoClaimAsync(s.Channel, s.Group, _consumer, minIdleMs, "0-0", count);
                        foreach (var e in claimed.ClaimedEntries) if (!e.IsNull) _ = Run(e);
                    }
                    var entries = await Db.StreamReadGroupAsync(s.Channel, s.Group, _consumer, ">", count);
                    if (entries.Length == 0) { await Task.Delay(pollMs, cts.Token); continue; }
                    foreach (var e in entries) _ = Run(e);
                }
                catch (OperationCanceledException) { break; }
                catch (Exception) { try { await Task.Delay(500, cts.Token); } catch (OperationCanceledException) { break; } }
            }
        });
        return new Stopper(async () =>
        {
            await cts.CancelAsync();
            var end = DateTime.UtcNow.AddSeconds(10);
            while (Volatile.Read(ref inFlight) > 0 && DateTime.UtcNow < end) await Task.Delay(10);
            await loop;
        });
    }

    public async Task<DispatchHealth> HealthAsync(CancellationToken ct)
    {
        try { if (_mux is null) return new(false, "not connected"); await Db.PingAsync(); return new(true, "PING answered"); }
        catch (Exception ex) { return new(false, $"PING failed ({ex.GetType().Name})"); }
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var c in _loops) await c.CancelAsync();
        if (_mux is not null) await _mux.CloseAsync();
    }

    private sealed class Stopper(Func<Task> stop) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync() => await stop();
    }
}

/// <summary>Durable, shared, atomic claims (one Lua step each); keys <c>pso:idem:&lt;group&gt;:&lt;event id&gt;</c> like every runtime.</summary>
public sealed class RedisIdempotencyStore(string url, string prefix = "pso:idem:") : IIdempotencyStore
{
    private const string Claim = "local v = redis.call('GET', KEYS[1])\nif v == '1' then return 'done' end\nif v and v ~= ARGV[1] then return 'busy' end\nredis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])\nreturn 'claimed'";
    private const string Renew = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('PEXPIRE', KEYS[1], ARGV[2]) return 1 end return 0";
    private const string Complete = "local v = redis.call('GET', KEYS[1])\nif v and v ~= '1' and v ~= ARGV[1] then return 0 end\nredis.call('SET', KEYS[1], '1', 'PX', ARGV[2])\nreturn 1";
    private const string Release = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";
    private readonly Lazy<Task<ConnectionMultiplexer>> _mux = new(() => ConnectionMultiplexer.ConnectAsync(RedisStreamsAdapter.Options(url)));

    private async Task<RedisResult> Run(string script, string key, string a, long? b = null)
    {
        var db = (await _mux.Value).GetDatabase();
        RedisValue[] args = b is null ? [a] : [a, Math.Max(1, b.Value)];
        var op = db.ScriptEvaluateAsync(script, [prefix + key], args);
        if (await Task.WhenAny(op, Task.Delay(5000)) != op) throw new DispatchException("PSO_DISPATCH_IDEMPOTENCY_UNAVAILABLE", "the idempotency store did not answer in time");
        return await op;
    }

    public async Task<ClaimResult> ClaimAsync(string key, string owner, int leaseMs) =>
        (string?)await Run(Claim, key, "p:" + owner, leaseMs) switch { "done" => ClaimResult.Done, "busy" => ClaimResult.Busy, _ => ClaimResult.Claimed };

    public async Task<bool> RenewAsync(string key, string owner, int leaseMs) => (long)await Run(Renew, key, "p:" + owner, leaseMs) == 1;
    public async Task<bool> CompleteAsync(string key, string owner, long ttlMs) => (long)await Run(Complete, key, "p:" + owner, ttlMs) == 1;
    public async Task ReleaseAsync(string key, string owner) => await Run(Release, key, "p:" + owner);
}

public sealed class RedisDispatchProvider : IDispatchProvider
{
    public string Name => "redis";
    public IDispatchAdapter CreateAdapter(PsoSettings s, IServiceProvider services) => new RedisStreamsAdapter(s.Dispatch.RedisUrl);
    public IIdempotencyStore? CreateIdempotencyStore(PsoSettings s, IServiceProvider services) => s.Dispatch.IdempotencyRedisUrl.Length > 0 ? new RedisIdempotencyStore(s.Dispatch.IdempotencyRedisUrl) : null;
}

public static class RedisDispatchExtensions
{
    /// <summary>PSO Dispatch over Redis Streams (PSO_DISPATCH_PROVIDER=redis) and the Redis idempotency store.</summary>
    public static PsoBuilder AddRedisDispatch(this PsoBuilder pso) => pso.AddDispatchProvider(new RedisDispatchProvider());
}
