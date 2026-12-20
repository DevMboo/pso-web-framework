using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Pso.Dispatch;
using Xunit;

namespace Pso.Tests;

/// <summary>Records what it handles: duplicates must reach it once.</summary>
public sealed class Recording : IDispatchHandler<JsonNode>
{
    public static readonly ConcurrentQueue<string> Seen = new();
    public Task HandleAsync(JsonNode payload, ConsumeContext ctx, CancellationToken ct) { Seen.Enqueue((string)payload["orderId"]!); return Task.CompletedTask; }
}

/// <summary>Always fails: retried, then dead-lettered.</summary>
public sealed class Failing : IDispatchHandler<JsonNode>
{
    public static int Calls;
    public Task HandleAsync(JsonNode payload, ConsumeContext ctx, CancellationToken ct) { Interlocked.Increment(ref Calls); throw new InvalidOperationException("no"); }
}

/// <summary>Idempotency and retry / dead-letter behaviour of the .NET runtime: the same rules as the TypeScript, Java, Python and PHP runtimes.</summary>
public sealed class DispatchBehaviourTests
{
    private static async Task<(WebApplication App, MemoryAdapter Adapter, DispatchRuntime Runtime)> Host<THandler>(string channel) where THandler : class, IDispatchHandler<JsonNode>
    {
        var events = Directory.CreateTempSubdirectory("pso-behaviour").FullName;
        File.WriteAllText(Path.Combine(events, "orders.events.json"), $$"""
            { "events": [ { "name": "orders.placed", "version": 1, "channel": "{{channel}}", "key": "orderId",
              "schema": { "type": "object", "required": ["orderId"], "properties": { "orderId": { "type": "string" } } } } ] }
            """);
        var env = new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "orders", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory", ["PSO_DISPATCH_RETRY_MAX_ATTEMPTS"] = "3",
            ["PSO_DISPATCH_RETRY_INITIAL_DELAY_MS"] = "1", ["PSO_DISPATCH_IDEMPOTENCY_STORE"] = "memory", ["PSO_LOG_FORMAT"] = "text",
        };
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        var pso = b.AddPso(PsoSettings.FromEnvironment(env));
        pso.EventsDirectory = events;
        pso.AddHandler<THandler, JsonNode>("orders.placed");
        var app = b.Build();
        app.UsePso();
        await app.StartAsync();
        var rt = app.Services.GetRequiredService<DispatchRuntime>();
        return (app, (MemoryAdapter)rt.Adapter, rt);
    }

    private static async Task Until(Func<bool> cond)
    {
        var end = DateTime.UtcNow.AddSeconds(10);
        while (!cond()) { if (DateTime.UtcNow > end) throw new TimeoutException("condition not reached"); await Task.Delay(20); }
    }

    [Fact]
    public async Task ARedeliveredEventIsHandledOnce()
    {
        var (app, adapter, rt) = await Host<Recording>("orders-a");
        await rt.PublishAsync("orders.placed", JsonNode.Parse("""{"orderId":"o-1"}""")!, new PublishOptions(CorrelationId: "corr-dup-1", Id: "evt-dup-1"));
        await Until(() => Recording.Seen.Contains("o-1"));
        var (channel, body, headers) = adapter.Published.First();
        await adapter.PublishRawAsync(channel, body, null, headers, "evt-dup-1", null, CancellationToken.None); // the broker delivers it again
        await Until(() => Interlocked.Read(ref rt.Metrics.Duplicates) == 1);
        Assert.Single(Recording.Seen, "o-1");
        await app.StopAsync();
    }

    [Fact]
    public async Task AFailingHandlerIsRetriedThenDeadLettered()
    {
        var (app, adapter, rt) = await Host<Failing>("orders-b");
        await rt.PublishAsync("orders.placed", JsonNode.Parse("""{"orderId":"o-2"}""")!);
        await Until(() => Interlocked.Read(ref rt.Metrics.DeadLettered) == 1);
        Assert.Equal(3, Failing.Calls);
        var dlq = Assert.Single(adapter.Published, p => p.Channel == "orders-b.dlq");
        Assert.Equal("3", dlq.Headers["x-pso-attempts"]);
        Assert.Equal("orders-b", dlq.Headers["x-pso-original-channel"]);
        Assert.StartsWith("handler-failed", dlq.Headers["x-pso-reason"]);
        await app.StopAsync();
    }

    [Fact]
    public async Task AValidlySignedEventFromAServiceThatDoesNotPublishItIsRefused()
    {
        // pentest F02: catalog consumes orders.placed; a message signed with catalog's OWN key (or another trusted service's key) that names
        // that service as the source must not be handled: the signature proves who sent it, not that the sender owns the event type
        const string ordersKey = "orders-key-ooooooooooooooooooooooooooooo", catalogKey = "catalog-key-cccccccccccccccccccccccccccc", billingKey = "billing-key-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        var events = Directory.CreateTempSubdirectory("pso-owner").FullName;
        File.WriteAllText(Path.Combine(events, "catalog.events.json"), """
            { "events": [ { "name": "orders.placed", "version": 1, "channel": "orders-owner", "publish": false, "from": "orders" } ] }
            """);
        var env = new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "catalog", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory", ["PSO_DISPATCH_IDEMPOTENCY_STORE"] = "memory", ["PSO_LOG_FORMAT"] = "text",
            ["PSO_DISPATCH_TRUST_MODE"] = "required", ["PSO_DISPATCH_SIGNING_KEY"] = catalogKey, ["PSO_DISPATCH_TRUST_KEY_ORDERS"] = ordersKey, ["PSO_DISPATCH_TRUST_KEY_BILLING"] = billingKey,
        };
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        var pso = b.AddPso(PsoSettings.FromEnvironment(env));
        pso.EventsDirectory = events;
        pso.AddHandler<OwnedRecording, JsonNode>("orders.placed");
        var app = b.Build();
        app.UsePso();
        await app.StartAsync();
        var adapter = (MemoryAdapter)app.Services.GetRequiredService<DispatchRuntime>().Adapter;
        foreach (var (source, key) in new[] { ("catalog", catalogKey), ("billing", billingKey), ("orders", ordersKey) })
        {
            var body = Envelope.Create("orders.placed", 1, source, new JsonObject { ["orderId"] = source }).Serialize();
            await adapter.PublishRawAsync("orders-owner", body, null, new Dictionary<string, string> { [DispatchTrust.Header] = DispatchTrust.Sign(key, "orders-owner", body) }, null, null, default);
        }
        await Until(() => OwnedRecording.Seen.Count == 1 && adapter.Published.Count(p => p.Channel == "orders-owner.dlq") == 2);
        Assert.Equal(["orders"], OwnedRecording.Seen.ToArray());
        Assert.All(adapter.Published.Where(p => p.Channel == "orders-owner.dlq"), p => Assert.Equal("PSO_DISPATCH_UNTRUSTED:not-producer", p.Headers["x-pso-reason"]));
        await app.StopAsync();
    }
}

public sealed class OwnedRecording : IDispatchHandler<JsonNode>
{
    public static readonly ConcurrentQueue<string> Seen = new();
    public Task HandleAsync(JsonNode payload, ConsumeContext ctx, CancellationToken ct) { Seen.Enqueue(ctx.VerifiedSource!); return Task.CompletedTask; }
}
