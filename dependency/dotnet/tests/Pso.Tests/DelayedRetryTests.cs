using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Confluent.Kafka;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Pso.Dispatch;
using Pso.Dispatch.Kafka;
using Pso.Dispatch.RabbitMQ;
using Pso.Dispatch.Redis;
using RabbitMQ.Client;
using StackExchange.Redis;
using Xunit;

namespace Pso.Tests;

/// <summary>Records every run with its attempt; fails while the attempt is &lt;= payload.failUntil.</summary>
public sealed class RetryProbe : IDispatchHandler<JsonNode>
{
    public static readonly ConcurrentQueue<(string Id, int Attempt, long At)> Seen = new();
    public static List<(int Attempt, long At)> Of(string id) => [.. Seen.Where(s => s.Id == id).Select(s => (s.Attempt, s.At))];

    public Task HandleAsync(JsonNode payload, ConsumeContext ctx, CancellationToken ct)
    {
        Seen.Enqueue(((string)payload["orderId"]!, ctx.Attempt, Environment.TickCount64));
        if (ctx.Attempt <= ((int?)payload["failUntil"] ?? 0)) throw new InvalidOperationException("probe failure");
        return Task.CompletedTask;
    }
}

/// <summary>Broker-side delayed redelivery: the shared contract (support/fixtures/contracts/dispatch/delayed-retry.json) and the runtime.</summary>
public sealed class DelayedRetryContractTests
{
    private static readonly JsonNode Fixture = ConformanceTests.Load("dispatch/delayed-retry.json");

    private static Dictionary<string, string> Strings(JsonNode? o) => o is JsonObject j ? j.ToDictionary(kv => kv.Key, kv => (string)kv.Value!) : [];

    [Fact]
    public void TopologyNames()
    {
        foreach (var n in Fixture["names"]!.AsArray())
        {
            var (channel, group, ms, prefix) = ((string)n!["channel"]!, (string)n["group"]!, (int)n["delayMs"]!, (string)n["rabbitmqPrefix"]!);
            Assert.Equal((string)n["redis"]!["delayed"]!, DispatchRetry.RedisDelayedKey(channel, group));
            Assert.Equal((string)n["redis"]!["stream"]!, DispatchRetry.RedisRetryStream(channel, group));
            Assert.Equal((string)n["rabbitmq"]!["queue"]!, DispatchRetry.RabbitMqQueue(prefix, channel, group));
            Assert.Equal((string)n["rabbitmq"]!["retryQueue"]!, DispatchRetry.RabbitMqRetryQueue(prefix, channel, group, ms));
            Assert.Equal("", (string)n["rabbitmq"]!["deadLetterExchange"]!); // the default exchange
            Assert.Equal((string)n["rabbitmq"]!["deadLetterRoutingKey"]!, DispatchRetry.RabbitMqQueue(prefix, channel, group));
            Assert.Equal((string)n["kafka"]!["topic"]!, DispatchRetry.KafkaRetryTopic(channel, group, ms));
            Assert.Equal((string)n["kafka"]!["consumerGroup"]!, DispatchRetry.KafkaRetryGroup(group));
        }
    }

    [Fact]
    public void SchedulesAndTiers()
    {
        foreach (var c in Fixture["schedules"]!.AsArray())
        {
            var r = c!["retry"]!;
            var delays = r["delays"]?.AsArray().Select(d => (int)DispatchRetry.ParseDuration((string)d!)!.Value).ToList() ?? [];
            var policy = new DispatchRetryPolicy(DispatchRetry.Delayed, (int)r["maxAttempts"]!, delays, (int)r["initialDelayMs"]!, (int)r["maxDelayMs"]!, (double)r["multiplier"]!, (bool)r["enabled"]!);
            Assert.True(c["delaysAfterAttempt"]!.AsArray().Select(x => (int)x!).SequenceEqual(policy.DelaysAfterAttempt), (string)c["name"]!);
            Assert.True(c["tiers"]!.AsArray().Select(x => (int)x!).SequenceEqual(policy.Tiers), (string)c["name"]!);
        }
    }

    [Fact]
    public void AttemptOfADelivery()
    {
        foreach (var c in Fixture["attempts"]!.AsArray())
            Assert.Equal((int)c!["attempt"]!, DispatchRetry.AttemptOf(Strings(c["headers"]), (string)c["group"]!, (int)c["maxAttempts"]!));
    }

    [Fact]
    public void HeadersOfAScheduledRetry()
    {
        foreach (var c in Fixture["retryHeaders"]!.AsArray())
        {
            var h = DispatchRetry.RetryHeaders(Strings(c!["original"]), (string)c["channel"]!, (string)c["group"]!, (int)c["nextAttempt"]!, (long)c["nowMs"]! + (long)c["delayMs"]!);
            var expected = Strings(c["scheduled"]);
            Assert.Equal(expected.OrderBy(kv => kv.Key, StringComparer.Ordinal), h.OrderBy(kv => kv.Key, StringComparer.Ordinal));
        }
    }

    private static Dictionary<string, string> Env(JsonNode c)
    {
        var env = new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory", ["PSO_LOG_FORMAT"] = "text",
            ["PSO_DISPATCH_RETRY_MODE"] = (string)c["mode"]! };
        if (c["delays"] is JsonArray d) env["PSO_DISPATCH_RETRY_DELAYS"] = string.Join(",", d.Select(x => (string)x!));
        if (c["maxAttempts"] is JsonNode m) env["PSO_DISPATCH_RETRY_MAX_ATTEMPTS"] = ((int)m).ToString(System.Globalization.CultureInfo.InvariantCulture);
        return env;
    }

    [Fact]
    public void ConfigurationValidation()
    {
        foreach (var c in Fixture["config"]!["valid"]!.AsArray())
        {
            var s = PsoSettings.FromEnvironment(Env(c!)).Dispatch;
            Assert.Equal((string)c!["mode"]!, s.RetryMode);
            Assert.Equal(c["delays"]?.AsArray().Count ?? 0, s.RetryDelays.Count);
        }
        foreach (var c in Fixture["config"]!["invalid"]!.AsArray())
        {
            var ex = Assert.Throws<PsoConfigurationException>(() => PsoSettings.FromEnvironment(Env(c!)));
            Assert.Equal("PSO_DISPATCH_RETRY", ex.Code);
            var delays = c!["delays"]?.AsArray().Select(x => (string)x!).ToList() ?? [];
            Assert.NotEmpty(DispatchRetry.Validate((string)c["mode"]!, delays, (int?)c["maxAttempts"] ?? 3, 1000, 30_000, 2));
        }
        var defaults = PsoSettings.FromEnvironment(new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory" }).Dispatch;
        Assert.Equal("inline", defaults.RetryMode);
        Assert.Empty(defaults.RetryDelays);
    }

    [Fact]
    public void Durations()
    {
        Assert.Equal(100, DispatchRetry.ParseDuration("100ms"));
        Assert.Equal(5000, DispatchRetry.ParseDuration("5s"));
        Assert.Equal(300_000, DispatchRetry.ParseDuration("5m"));
        Assert.Equal(7L * 24 * 3600_000, DispatchRetry.ParseDuration("168h"));
        foreach (var bad in new[] { "5 seconds", "5", "1.5s", "-1s", "5d", "" }) Assert.Null(DispatchRetry.ParseDuration(bad));
    }
}

/// <summary>A transport without delayed redelivery: the runtime refuses retry mode "delayed" instead of faking it.</summary>
internal sealed class NoDelayProvider : IDispatchProvider
{
    public string Name => "redis";
    public IDispatchAdapter CreateAdapter(PsoSettings settings, IServiceProvider services) => new NoDelayAdapter();

    private sealed class NoDelayAdapter : IDispatchAdapter
    {
        private readonly MemoryAdapter _m = new();
        public string Provider => "nodelay";
        public Task ConnectAsync(CancellationToken ct) => Task.CompletedTask;
        public Task<PublishResult> PublishRawAsync(string c, byte[] b, string? k, IReadOnlyDictionary<string, string>? h, string? id, string? rk, CancellationToken ct) => _m.PublishRawAsync(c, b, k, h, id, rk, ct);
        public Task<IAsyncDisposable> SubscribeAsync(Subscription s, CancellationToken ct) => _m.SubscribeAsync(s, ct);
        public Task<DispatchHealth> HealthAsync(CancellationToken ct) => _m.HealthAsync(ct);
        public ValueTask DisposeAsync() => _m.DisposeAsync();
    }
}

/// <summary>Delayed redelivery against real brokers (PSO_TEST_REDIS_URL, PSO_TEST_RABBITMQ_URL, PSO_TEST_KAFKA_BROKERS) and the in-process transport.</summary>
public sealed class DelayedRetryRuntimeTests
{
    // a fresh consumer group per test (xunit creates an instance per test): every run is a cold start for the broker
    private readonly string Group = $"orders-{Guid.NewGuid().ToString("N")[..8]}";

    private static string? BrokerUrl(string provider) => Environment.GetEnvironmentVariable(provider switch
    {
        "redis" => "PSO_TEST_REDIS_URL", "rabbitmq" => "PSO_TEST_RABBITMQ_URL", "kafka" => "PSO_TEST_KAFKA_BROKERS", _ => "PSO_TEST_NONE",
    });

    private static string Channel(string provider) => $"dr-{provider}-{Guid.NewGuid().ToString("N")[..10]}";

    internal async Task<(WebApplication App, DispatchRuntime Rt)> StartHost(string provider, string channel, Dictionary<string, string> extra, Action<PsoBuilder>? configure = null)
    {
        var events = Directory.CreateTempSubdirectory("pso-delayed").FullName;
        File.WriteAllText(Path.Combine(events, "orders.events.json"), $$"""{ "events": [ { "name": "orders.placed", "version": 1, "channel": "{{channel}}" } ] }""");
        var env = new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = Group, ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = provider, ["PSO_DISPATCH_IDEMPOTENCY_STORE"] = "memory", ["PSO_LOG_FORMAT"] = "text",
            ["PSO_LOG_LEVEL"] = "warn", ["PSO_DISPATCH_RETRY_MAX_ATTEMPTS"] = "3",
        };
        var url = BrokerUrl(provider);
        if (url is not null) env[provider switch { "redis" => "PSO_DISPATCH_REDIS_URL", "rabbitmq" => "PSO_DISPATCH_RABBITMQ_URL", _ => "PSO_DISPATCH_KAFKA_BROKERS" }] = url;
        foreach (var (k, v) in extra) env[k] = v;
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        var pso = b.AddPso(PsoSettings.FromEnvironment(env));
        pso.EventsDirectory = events;
        if (configure is not null) configure(pso);
        else if (provider == "redis") pso.AddRedisDispatch();
        else if (provider == "rabbitmq") pso.AddRabbitMqDispatch();
        else if (provider == "kafka") pso.AddKafkaDispatch();
        pso.AddHandler<RetryProbe, JsonNode>("orders.placed");
        var app = b.Build();
        app.UsePso();
        await app.StartAsync();
        return (app, app.Services.GetRequiredService<DispatchRuntime>());
    }

    private static async Task Until(Func<bool> cond, int seconds = 60)
    {
        var end = DateTime.UtcNow.AddSeconds(seconds);
        while (!cond()) { if (DateTime.UtcNow > end) throw new TimeoutException("condition not reached"); await Task.Delay(25); }
    }

    private static async Task Stop(WebApplication app) { await app.StopAsync(); await app.DisposeAsync(); }

    /// <summary>A Redis that comes back without its data has no groups any more (NOGROUP at every read): deleting the streams does the same to one consumer.</summary>
    [Fact]
    public async Task RedisLostTheConsumerGroup()
    {
        var url = BrokerUrl("redis");
        if (url is null) return;
        var channel = Channel("lost");
        var u = new Uri(url);
        await using var mux = await ConnectionMultiplexer.ConnectAsync($"{u.Host}:{u.Port}");
        await using var adapter = new RedisStreamsAdapter(url);
        await adapter.ConnectAsync(CancellationToken.None);
        ConcurrentQueue<string> seen = new(), warnings = new();
        await using var sub = await adapter.SubscribeAsync(new Subscription(channel, "g", 2, 10, async d => { seen.Enqueue(System.Text.Encoding.UTF8.GetString(d.Body)); await d.Ack(); }, [200], warnings.Enqueue), CancellationToken.None);
        for (var n = 1; n <= 3; n++)
        {
            if (n > 1) await mux.GetDatabase().KeyDeleteAsync([channel, DispatchRetry.RedisRetryStream(channel, "g")]);
            await adapter.PublishRawAsync(channel, System.Text.Encoding.UTF8.GetBytes($"e{n}"), null, null, null, null, CancellationToken.None);
            await Until(() => seen.Contains($"e{n}"), 20);
        }
        await mux.GetDatabase().StreamAddAsync(DispatchRetry.RedisRetryStream(channel, "g"), "envelope", "retry");
        await Until(() => seen.Contains("retry"), 20); // the retry stream is read again as well
        Assert.Equal(4, seen.Count);
        Assert.Contains(warnings, w => w.Contains("created again", StringComparison.Ordinal));
    }

    private static Task Publish(DispatchRuntime rt, string id, int failUntil) =>
        rt.PublishAsync("orders.placed", JsonNode.Parse($$"""{"orderId":"{{id}}","failUntil":{{failUntil}}}""")!);

    /// <summary>The dead letter's headers, read from the broker itself.</summary>
    private static async Task<Dictionary<string, string>> DeadLetter(string provider, string channel)
    {
        var url = BrokerUrl(provider)!;
        switch (provider)
        {
            case "redis":
            {
                var u = new Uri(url);
                await using var mux = await ConnectionMultiplexer.ConnectAsync($"{u.Host}:{u.Port}");
                var e = Assert.Single(await mux.GetDatabase().StreamRangeAsync($"{channel}.dlq"));
                return e.Values.Where(v => v.Name.ToString().StartsWith("h:", StringComparison.Ordinal)).ToDictionary(v => v.Name.ToString()[2..], v => v.Value.ToString());
            }
            case "rabbitmq":
            {
                await using var conn = await new ConnectionFactory { Uri = new Uri(url) }.CreateConnectionAsync();
                await using var ch = await conn.CreateChannelAsync();
                var m = await ch.BasicGetAsync($"pso.{channel}.dlq", autoAck: true) ?? throw new InvalidOperationException("no dead letter");
                return m.BasicProperties.Headers!.ToDictionary(kv => kv.Key, kv => kv.Value is byte[] b ? System.Text.Encoding.UTF8.GetString(b) : kv.Value?.ToString() ?? "");
            }
            default:
            {
                using var c = new ConsumerBuilder<string?, byte[]>(new ConsumerConfig { BootstrapServers = url, GroupId = $"probe-{Guid.NewGuid():N}", AutoOffsetReset = AutoOffsetReset.Earliest, EnableAutoCommit = false }).Build();
                c.Subscribe($"{channel}.dlq");
                var end = DateTime.UtcNow.AddSeconds(30);
                while (DateTime.UtcNow < end)
                {
                    var r = c.Consume(TimeSpan.FromMilliseconds(500));
                    if (r is { IsPartitionEOF: false, Message: not null }) { c.Close(); return r.Message.Headers.ToDictionary(h => h.Key, h => System.Text.Encoding.UTF8.GetString(h.GetValueBytes())); }
                }
                throw new TimeoutException("no dead letter");
            }
        }
    }

    private static readonly Dictionary<string, string> Delayed2s = new() { ["PSO_DISPATCH_RETRY_MODE"] = "delayed", ["PSO_DISPATCH_RETRY_DELAYS"] = "2s" };

    [Theory]
    [InlineData("redis")]
    [InlineData("rabbitmq")]
    [InlineData("kafka")]
    [InlineData("memory")]
    public async Task AFailedMessageComesBackFromTheBrokerAfterTheDelayAndOthersFlowMeanwhile(string provider)
    {
        Assert.SkipWhen(provider != "memory" && BrokerUrl(provider) is null, $"no {provider} broker (PSO_TEST_* not set)");
        var channel = Channel(provider);
        var (app, rt) = await StartHost(provider, channel, Delayed2s);
        try
        {
            var failing = $"f-{Guid.NewGuid():N}";
            var ok = $"o-{Guid.NewGuid():N}";
            await Publish(rt, failing, 99);
            await Until(() => RetryProbe.Of(failing).Count == 1);
            await Publish(rt, ok, 0);
            await Until(() => Interlocked.Read(ref rt.Metrics.DeadLettered) == 1);
            var runs = RetryProbe.Of(failing);
            Assert.Equal(new[] { 1, 2, 3 }, runs.Select(r => r.Attempt));
            for (var i = 1; i < runs.Count; i++)
            {
                var gap = runs[i].At - runs[i - 1].At;
                Assert.InRange(gap, 1900, 20_000); // the delay (2s) minus 100ms, generous upper bound
            }
            var other = Assert.Single(RetryProbe.Of(ok));
            Assert.Equal(1, other.Attempt);
            Assert.True(other.At < runs[1].At, "the other message is handled while the failed one waits in the broker");
            Assert.Equal(2, Interlocked.Read(ref rt.Metrics.Retried));
            Dictionary<string, string> dlq;
            if (provider == "memory") dlq = new(((MemoryAdapter)rt.Adapter).Published.Single(p => p.Channel == $"{channel}.dlq").Headers);
            else dlq = await DeadLetter(provider, channel);
            Assert.Equal("3", dlq["x-pso-attempts"]);
            Assert.Equal(Group, dlq["x-pso-group"]);
            Assert.Equal(channel, dlq["x-pso-original-channel"]);
            Assert.Equal("handler-failed:InvalidOperationException", dlq["x-pso-reason"]);
        }
        finally { await Stop(app); }
    }

    [Theory]
    [InlineData("redis")]
    [InlineData("rabbitmq")]
    [InlineData("kafka")]
    public async Task AScheduledRetrySurvivesAConsumerRestart(string provider)
    {
        Assert.SkipWhen(BrokerUrl(provider) is null, $"no {provider} broker (PSO_TEST_* not set)");
        var channel = Channel(provider);
        var extra = new Dictionary<string, string> { ["PSO_DISPATCH_RETRY_MODE"] = "delayed", ["PSO_DISPATCH_RETRY_DELAYS"] = "3s" };
        var (app, rt) = await StartHost(provider, channel, extra);
        var id = $"r-{Guid.NewGuid():N}";
        try
        {
            await Publish(rt, id, 1); // fails once
            await Until(() => Interlocked.Read(ref rt.Metrics.Retried) == 1);
            await Task.Delay(300); // the broker accepted it and the original is acknowledged
        }
        finally { await Stop(app); }
        Assert.Single(RetryProbe.Of(id));
        await Task.Delay(3500); // the retry falls due while no consumer runs
        var (app2, rt2) = await StartHost(provider, channel, extra);
        try
        {
            await Until(() => Interlocked.Read(ref rt2.Metrics.Consumed) == 1);
            Assert.Equal(new[] { 1, 2 }, RetryProbe.Of(id).Select(r => r.Attempt));
            Assert.Equal(0, Interlocked.Read(ref rt2.Metrics.DeadLettered));
        }
        finally { await Stop(app2); }
    }

    [Theory]
    [InlineData("redis")]
    [InlineData("rabbitmq")]
    [InlineData("kafka")]
    public async Task InlineRetriesAreUnchanged(string provider)
    {
        Assert.SkipWhen(BrokerUrl(provider) is null, $"no {provider} broker (PSO_TEST_* not set)");
        var channel = Channel(provider);
        var (app, rt) = await StartHost(provider, channel, new() { ["PSO_DISPATCH_RETRY_INITIAL_DELAY_MS"] = "100" });
        try
        {
            var id = $"i-{Guid.NewGuid():N}";
            await Publish(rt, id, 99);
            await Until(() => Interlocked.Read(ref rt.Metrics.DeadLettered) == 1);
            Assert.Equal(new[] { 1, 2, 3 }, RetryProbe.Of(id).Select(r => r.Attempt));
            Assert.Equal(2, Interlocked.Read(ref rt.Metrics.Retried));
            var dlq = await DeadLetter(provider, channel);
            Assert.Equal("3", dlq["x-pso-attempts"]);
            Assert.False(dlq.ContainsKey("x-pso-attempt"));
            // no delay topology is declared in inline mode
            var url = BrokerUrl(provider)!;
            if (provider == "redis")
            {
                var u = new Uri(url);
                await using var mux = await ConnectionMultiplexer.ConnectAsync($"{u.Host}:{u.Port}");
                Assert.False(await mux.GetDatabase().KeyExistsAsync(DispatchRetry.RedisRetryStream(channel, Group)));
            }
            else if (provider == "rabbitmq")
            {
                await using var conn = await new ConnectionFactory { Uri = new Uri(url) }.CreateConnectionAsync();
                await using var ch = await conn.CreateChannelAsync();
                await Assert.ThrowsAnyAsync<Exception>(() => ch.QueueDeclarePassiveAsync(DispatchRetry.RabbitMqRetryQueue("pso.", channel, Group, 100)));
            }
            else
            {
                using var admin = new AdminClientBuilder(new AdminClientConfig { BootstrapServers = url }).Build();
                Assert.DoesNotContain(admin.GetMetadata(TimeSpan.FromSeconds(10)).Topics, t => t.Topic.StartsWith($"{channel}.{Group}.retry-", StringComparison.Ordinal));
            }
        }
        finally { await Stop(app); }
    }

    [Fact]
    public async Task ATransportWithoutDelayedRetryRefusesToStart()
    {
        var ex = await Assert.ThrowsAsync<DispatchException>(() => StartHost("redis", Channel("nodelay"),
            new() { ["PSO_DISPATCH_RETRY_MODE"] = "delayed", ["PSO_DISPATCH_REDIS_URL"] = "redis://unused:6379" }, pso => pso.AddDispatchProvider(new NoDelayProvider())));
        Assert.Equal("PSO_DISPATCH_RETRY_MODE", ex.Code);
    }
}
