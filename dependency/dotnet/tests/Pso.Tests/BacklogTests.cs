using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Pso.Dispatch;
using Pso.Dispatch.Kafka;
using Pso.Dispatch.RabbitMQ;
using Pso.Dispatch.Redis;
using Pso.Observability;
using Xunit;

namespace Pso.Tests;

/// <summary>The backlog sampler's rules (deadline, skipped ticks, null + reason, empty sample), its settings and the /metrics format.</summary>
public sealed class BacklogSamplerTests
{
    private sealed class FakeProbe(Func<string, Task<ConsumerBacklogReading>> backlog, Func<string, Task<long>>? depth = null) : IDispatchBacklogProbe
    {
        public int Questions;
        public Task<ConsumerBacklogReading> ConsumerBacklogAsync(string channel, string group, CancellationToken ct) { Interlocked.Increment(ref Questions); return backlog(channel); }
        public Task<long> DeadLetterDepthAsync(string deadLetterChannel, CancellationToken ct) { Interlocked.Increment(ref Questions); return (depth ?? (_ => Task.FromResult(0L)))(deadLetterChannel); }
    }

    [Fact]
    public async Task AnUnansweredQuestionIsNullWithItsReasonAndTheNextTickIsSkipped()
    {
        var hang = new TaskCompletionSource<ConsumerBacklogReading>(TaskCreationOptions.RunContinuationsAsynchronously);
        var probe = new FakeProbe(c => c == "slow" ? hang.Task : Task.FromResult(new ConsumerBacklogReading(3, null)));
        await using var s = new BacklogSampler(probe, "fake", [("slow", "g"), ("fast", "g"), ("fast", "g")], new BacklogSettings(1000, 100));
        var first = await s.SampleNowAsync();
        Assert.NotNull(first);
        var slow = Assert.Single(first.Consumers, c => c.Channel == "slow");
        Assert.Null(slow.Lag);
        Assert.Equal("timeout", slow.Error);
        var fast = Assert.Single(first.Consumers, c => c.Channel == "fast"); // duplicates are asked once
        Assert.Equal(3, fast.Lag);
        Assert.Null(fast.Error);
        Assert.Equal(new[] { "fast.dlq", "slow.dlq" }, first.DeadLetters.Select(d => d.DeadLetterChannel).Order());
        Assert.All(first.DeadLetters, d => Assert.Equal(0, d.Depth));
        var asked = probe.Questions;
        Assert.Null(await s.SampleNowAsync()); // the broker still owes an answer: nothing more is asked
        Assert.Equal(asked, probe.Questions);
        hang.SetResult(new ConsumerBacklogReading(7, 1));
        await Task.Delay(50);
        var third = await s.SampleNowAsync();
        Assert.NotNull(third);
        Assert.Same(third, s.Snapshot);
    }

    [Fact]
    public async Task AFailureReasonIsTheCodeOrTheTypeNeverTheMessage()
    {
        var probe = new FakeProbe(c => c == "a" ? throw new DispatchException("PSO_DISPATCH_GROUP_MISSING", "redis://user:pw@host") : Task.FromException<ConsumerBacklogReading>(new InvalidOperationException("amqp://guest:secret@host")),
            _ => throw new IOException("kafka://secret"));
        await using var s = new BacklogSampler(probe, "fake", [("a", "g"), ("b", "g")], new BacklogSettings(1000, 500));
        var snap = (await s.SampleNowAsync())!;
        Assert.Equal("PSO_DISPATCH_GROUP_MISSING", snap.Consumers.Single(c => c.Channel == "a").Error);
        Assert.Equal("InvalidOperationException", snap.Consumers.Single(c => c.Channel == "b").Error);
        Assert.All(snap.DeadLetters, d => { Assert.Null(d.Depth); Assert.Equal("IOException", d.Error); });
    }

    [Fact]
    public async Task NoConsumersIsACompleteEmptySampleAndDeadLettersOffAreNotAsked()
    {
        var probe = new FakeProbe(_ => Task.FromResult(new ConsumerBacklogReading(0, null)));
        await using (var none = new BacklogSampler(probe, "fake", [], new BacklogSettings(1000, 500)))
        {
            none.Start();
            Assert.NotNull(none.Snapshot);
            Assert.Empty(none.Snapshot!.Consumers);
            Assert.Empty(none.Snapshot.DeadLetters);
            Assert.Equal(0, probe.Questions);
        }
        await using var noDlq = new BacklogSampler(probe, "fake", [("c", "g")], new BacklogSettings(1000, 500), deadLetter: false);
        var snap = (await noDlq.SampleNowAsync())!;
        Assert.Single(snap.Consumers);
        Assert.Empty(snap.DeadLetters);
        Assert.Equal(1, probe.Questions);
    }

    [Fact]
    public async Task TheTimerSamplesImmediatelyAndThenEveryInterval()
    {
        var probe = new FakeProbe(_ => Task.FromResult(new ConsumerBacklogReading(1, null)));
        await using var s = new BacklogSampler(probe, "fake", [("c", "g")], new BacklogSettings(1000, 500));
        s.Start();
        var end = DateTime.UtcNow.AddSeconds(5);
        while (s.Snapshot is null && DateTime.UtcNow < end) await Task.Delay(10);
        Assert.NotNull(s.Snapshot);
        Assert.True(probe.Questions <= 2, "the first sample runs at start, not after the first interval");
        await Task.Delay(2300);
        Assert.InRange(probe.Questions, 4, 8);
    }

    [Theory]
    [InlineData("", "", 15_000, 2_000)]
    [InlineData("0s", "", 0, 2_000)]
    [InlineData("1s", "", 1_000, 1_000)]
    [InlineData("1m", "500ms", 60_000, 500)]
    [InlineData("1h", "30s", 3_600_000, 30_000)]
    public void Settings(string interval, string timeout, int intervalMs, int timeoutMs)
    {
        var p = new List<string>();
        var s = BacklogSettings.Load(k => k == "PSO_DISPATCH_BACKLOG_INTERVAL" ? interval : timeout, p);
        Assert.Empty(p);
        Assert.Equal(new BacklogSettings(intervalMs, timeoutMs), s);
    }

    [Theory]
    [InlineData("500ms", "")]
    [InlineData("2h", "")]
    [InlineData("fast", "")]
    [InlineData("2s", "3s")]
    [InlineData("1m", "50ms")]
    [InlineData("1m", "31s")]
    [InlineData("1m", "x")]
    public void InvalidSettingsAreConfigurationProblems(string interval, string timeout)
    {
        var p = new List<string>();
        BacklogSettings.Load(k => k == "PSO_DISPATCH_BACKLOG_INTERVAL" ? interval : timeout, p);
        Assert.Single(p);
        var ex = Assert.Throws<PsoConfigurationException>(() => PsoSettings.FromEnvironment(new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "orders", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory",
            ["PSO_DISPATCH_BACKLOG_INTERVAL"] = interval, ["PSO_DISPATCH_BACKLOG_TIMEOUT"] = timeout,
        }));
        Assert.Contains(ex.Problems, x => x.Contains("PSO_DISPATCH_BACKLOG", StringComparison.Ordinal));
    }

    [Fact]
    public void PrometheusGaugesHaveTypeLinesAndANullIsNoSeries()
    {
        var m = new PsoMetrics(Options.Create(PsoSettings.FromEnvironment(new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders" })));
        var snap = new BacklogSnapshot("redis", DateTimeOffset.UtcNow, 1, 15_000,
            [new("orders", "billing", 5, 2), new("orders", "audit", null, null, "timeout")], [new("orders", "orders.dlq", 1), new("refunds", "refunds.dlq", null, "timeout")]);
        m.AddTypedGauges("pso_dispatch_consumer_lag", () => snap.Consumers.Where(c => c.Lag is not null).Select(c => (new[] { ("channel", c.Channel), ("group", c.Group) }, (double)c.Lag!.Value)));
        m.AddTypedGauges("pso_dispatch_consumer_pending", () => snap.Consumers.Where(c => c.Pending is not null).Select(c => (new[] { ("channel", c.Channel), ("group", c.Group) }, (double)c.Pending!.Value)));
        m.AddTypedGauges("pso_dispatch_dead_letter_depth", () => snap.DeadLetters.Where(d => d.Depth is not null).Select(d => (new[] { ("channel", d.DeadLetterChannel) }, (double)d.Depth!.Value)));
        m.AddTypedGauges("pso_empty", () => []);
        var text = m.Render();
        Assert.Contains("# TYPE pso_dispatch_consumer_lag gauge\npso_dispatch_consumer_lag{service=\"orders\",channel=\"orders\",group=\"billing\"} 5\n", text);
        Assert.Contains("# TYPE pso_dispatch_consumer_pending gauge\npso_dispatch_consumer_pending{service=\"orders\",channel=\"orders\",group=\"billing\"} 2\n", text);
        Assert.Contains("# TYPE pso_dispatch_dead_letter_depth gauge\npso_dispatch_dead_letter_depth{service=\"orders\",channel=\"orders.dlq\"} 1\n", text);
        Assert.DoesNotContain("audit", text);
        Assert.DoesNotContain("refunds", text);
        Assert.DoesNotContain("pso_empty", text);
    }

    [Fact]
    public async Task ATransportWithoutAProbeHasNoBacklogAndIntervalZeroRegistersNothing()
    {
        var events = Directory.CreateTempSubdirectory("pso-backlog").FullName;
        File.WriteAllText(Path.Combine(events, "orders.events.json"), """{ "events": [ { "name": "orders.placed", "version": 1, "channel": "orders-bl" } ] }""");
        foreach (var interval in new[] { "15s", "0s" })
        {
            var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
            b.WebHost.UseTestServer();
            var pso = b.AddPso(PsoSettings.FromEnvironment(new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory", ["PSO_LOG_FORMAT"] = "text", ["PSO_DISPATCH_BACKLOG_INTERVAL"] = interval }));
            pso.EventsDirectory = events;
            pso.AddHandler<RetryProbe, JsonNode>("orders.placed");
            var app = b.Build();
            app.UsePso();
            await app.StartAsync();
            try
            {
                var backlog = app.Services.GetService<DispatchBacklog>();
                if (interval == "0s") Assert.Null(backlog);
                else { Assert.NotNull(backlog); Assert.Null(backlog.Sampler); Assert.Null(backlog.Snapshot); }
                var text = await app.GetTestClient().GetStringAsync("/metrics");
                Assert.Contains("pso_dispatch_published_total", text);
                Assert.DoesNotContain("pso_dispatch_consumer_lag", text);
            }
            finally { await app.StopAsync(); await app.DisposeAsync(); }
        }
    }
}

/// <summary>
/// Consumer lag and dead-letter depth read from real brokers (PSO_TEST_REDIS_URL, PSO_TEST_RABBITMQ_URL, PSO_TEST_KAFKA_BROKERS): caught up -> 0;
/// consumer stopped and 5 published -> 5; consumer back -> 0; a message whose handler always fails -> dead-letter depth 1, on /metrics too.
/// </summary>
public sealed class BacklogBrokerTests
{
    private readonly string Group = $"bl-{Guid.NewGuid().ToString("N")[..8]}";

    private static string? BrokerUrl(string provider) => Environment.GetEnvironmentVariable(provider switch
    {
        "redis" => "PSO_TEST_REDIS_URL", "rabbitmq" => "PSO_TEST_RABBITMQ_URL", "kafka" => "PSO_TEST_KAFKA_BROKERS", _ => "PSO_TEST_NONE",
    });

    private async Task<(WebApplication App, DispatchRuntime Rt)> StartHost(string provider, string channel, bool consume)
    {
        var events = Directory.CreateTempSubdirectory("pso-backlog").FullName;
        File.WriteAllText(Path.Combine(events, "orders.events.json"), $$"""{ "events": [ { "name": "orders.placed", "version": 1, "channel": "{{channel}}" } ] }""");
        var env = new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = Group, ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = provider, ["PSO_DISPATCH_IDEMPOTENCY_STORE"] = "memory", ["PSO_LOG_FORMAT"] = "text",
            ["PSO_LOG_LEVEL"] = "error", ["PSO_DISPATCH_RETRY_MAX_ATTEMPTS"] = "1", ["PSO_DISPATCH_BACKLOG_INTERVAL"] = "1s",
            [provider switch { "redis" => "PSO_DISPATCH_REDIS_URL", "rabbitmq" => "PSO_DISPATCH_RABBITMQ_URL", _ => "PSO_DISPATCH_KAFKA_BROKERS" }] = BrokerUrl(provider)!,
        };
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        var pso = b.AddPso(PsoSettings.FromEnvironment(env));
        pso.EventsDirectory = events;
        if (provider == "redis") pso.AddRedisDispatch();
        else if (provider == "rabbitmq") pso.AddRabbitMqDispatch();
        else pso.AddKafkaDispatch();
        if (consume) pso.AddHandler<RetryProbe, JsonNode>("orders.placed");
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

    /// <summary>Samples until the condition holds (offsets and queue counters reach the broker's answers a moment after the ack).</summary>
    private static async Task<BacklogSnapshot> SampleUntil(BacklogSampler s, Func<BacklogSnapshot, bool> cond, int seconds = 30)
    {
        var end = DateTime.UtcNow.AddSeconds(seconds);
        BacklogSnapshot? last = null;
        while (DateTime.UtcNow < end)
        {
            last = await s.SampleNowAsync() ?? last;
            if (last is not null && cond(last)) return last;
            await Task.Delay(200);
        }
        throw new TimeoutException($"backlog not reached; last: {(last is null ? "none" : string.Join("; ", last.Consumers.Select(c => $"{c.Channel}/{c.Group} lag={c.Lag} pending={c.Pending} err={c.Error}").Concat(last.DeadLetters.Select(d => $"{d.DeadLetterChannel}={d.Depth} err={d.Error}"))))}");
    }

    private static Task Publish(DispatchRuntime rt, string id, int failUntil) =>
        rt.PublishAsync("orders.placed", JsonNode.Parse($$"""{"orderId":"{{id}}","failUntil":{{failUntil}}}""")!);

    private static async Task Stop(WebApplication app) { await app.StopAsync(); await app.DisposeAsync(); }

    [Theory]
    [InlineData("redis")]
    [InlineData("rabbitmq")]
    [InlineData("kafka")]
    public async Task LagAndDeadLetterDepthComeFromTheBroker(string provider)
    {
        Assert.SkipWhen(BrokerUrl(provider) is null, $"no {provider} broker (PSO_TEST_* not set)");
        var channel = $"bl-{provider}-{Guid.NewGuid().ToString("N")[..10]}";
        var pendingKnown = provider == "redis";

        // 1. the group is caught up: lag 0, nothing dead-lettered
        var (app, rt) = await StartHost(provider, channel, consume: true);
        try
        {
            var first = $"a-{Guid.NewGuid():N}";
            await Publish(rt, first, 0);
            await Until(() => Interlocked.Read(ref rt.Metrics.Consumed) == 1);
            var sampler = app.Services.GetRequiredService<DispatchBacklog>().Sampler!;
            var snap = await SampleUntil(sampler, x => x.Consumers.Single().Lag == 0);
            var c = Assert.Single(snap.Consumers);
            Assert.Equal((channel, Group), (c.Channel, c.Group));
            Assert.Null(c.Error);
            Assert.Equal(pendingKnown ? (long?)0 : null, c.Pending);
            var d = Assert.Single(snap.DeadLetters);
            Assert.Equal((channel, $"{channel}.dlq", 0L), (d.Channel, d.DeadLetterChannel, d.Depth));
        }
        finally { await Stop(app); }

        // 2. no consumer runs: 5 published -> lag 5 (asked through the publisher's transport)
        var (pub, pubRt) = await StartHost(provider, channel, consume: false);
        try
        {
            for (var i = 0; i < 5; i++) await Publish(pubRt, $"b{i}-{Guid.NewGuid():N}", 0);
            var probe = Assert.IsAssignableFrom<IDispatchBacklogProbe>(pubRt.Adapter);
            await using var s = new BacklogSampler(probe, provider, [(channel, Group)], new BacklogSettings(1000, 2000));
            var snap = await SampleUntil(s, x => x.Consumers.Single().Lag == 5);
            Assert.Null(snap.Consumers.Single().Error);
            Assert.Equal(0, snap.DeadLetters.Single().Depth);
            // this host consumes nothing: an empty sample, no series
            var text = await pub.GetTestClient().GetStringAsync("/metrics");
            Assert.DoesNotContain("pso_dispatch_consumer_lag", text);
        }
        finally { await Stop(pub); }

        // 3. a consumer of the same group comes back -> lag 0; 4. a message whose handler always fails -> dead-letter depth 1
        var (app3, rt3) = await StartHost(provider, channel, consume: true);
        try
        {
            await Until(() => Interlocked.Read(ref rt3.Metrics.Consumed) == 5);
            var sampler = app3.Services.GetRequiredService<DispatchBacklog>().Sampler!;
            await SampleUntil(sampler, x => x.Consumers.Single().Lag == 0);
            await Publish(rt3, $"f-{Guid.NewGuid():N}", 99);
            await Until(() => Interlocked.Read(ref rt3.Metrics.DeadLettered) == 1);
            var snap = await SampleUntil(sampler, x => x.DeadLetters.Single().Depth == 1 && x.Consumers.Single().Lag == 0);
            Assert.Equal(pendingKnown ? (long?)0 : null, snap.Consumers.Single().Pending);

            // the background timer (1s) publishes the same on /metrics
            var client = app3.GetTestClient();
            var labels = $"service=\"{Group}\",channel=\"{channel}\",group=\"{Group}\"";
            string text = "";
            var end = DateTime.UtcNow.AddSeconds(20);
            while (DateTime.UtcNow < end)
            {
                text = await client.GetStringAsync("/metrics");
                if (text.Contains($"pso_dispatch_dead_letter_depth{{service=\"{Group}\",channel=\"{channel}.dlq\"}} 1\n", StringComparison.Ordinal)) break;
                await Task.Delay(200);
            }
            Assert.Contains("# TYPE pso_dispatch_consumer_lag gauge\n", text);
            Assert.Contains($"pso_dispatch_consumer_lag{{{labels}}} 0\n", text);
            Assert.Contains("# TYPE pso_dispatch_dead_letter_depth gauge\n", text);
            Assert.Contains($"pso_dispatch_dead_letter_depth{{service=\"{Group}\",channel=\"{channel}.dlq\"}} 1\n", text);
            if (pendingKnown) Assert.Contains($"# TYPE pso_dispatch_consumer_pending gauge\npso_dispatch_consumer_pending{{{labels}}} 0\n", text);
            else Assert.DoesNotContain("pso_dispatch_consumer_pending", text);
        }
        finally { await Stop(app3); }
    }

    [Fact]
    public async Task AMissingRabbitMqQueueIsNullWithAReasonAndTheProbeChannelRecovers()
    {
        Assert.SkipWhen(BrokerUrl("rabbitmq") is null, "no rabbitmq broker (PSO_TEST_* not set)");
        var channel = $"bl-rmq-{Guid.NewGuid().ToString("N")[..10]}";
        await using var adapter = new RabbitMqAdapter(BrokerUrl("rabbitmq")!);
        await adapter.ConnectAsync(CancellationToken.None);
        await using var s = new BacklogSampler(adapter, "rabbitmq", [(channel, "nobody")], new BacklogSettings(1000, 2000));
        var snap = (await s.SampleNowAsync())!;
        Assert.Null(snap.Consumers.Single().Lag);
        Assert.NotNull(snap.Consumers.Single().Error);
        Assert.DoesNotContain("guest", snap.Consumers.Single().Error!);
        // the failed passive declare closed only the probe's channel: the publisher still works and the next question is answered
        var sub = await adapter.SubscribeAsync(new Subscription(channel, "g", 1, 10, d => d.Ack()), CancellationToken.None);
        await adapter.PublishRawAsync(channel, "{}"u8.ToArray(), null, null, null, "x", CancellationToken.None);
        await sub.DisposeAsync();
        var r = await adapter.ConsumerBacklogAsync(channel, "g", CancellationToken.None);
        Assert.NotNull(r.Lag);
        Assert.Null(r.Pending);
        Assert.Equal(0, await adapter.DeadLetterDepthAsync($"{channel}.dlq", CancellationToken.None));
    }
}
