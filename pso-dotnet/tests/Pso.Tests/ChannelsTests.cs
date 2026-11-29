using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Pso.Channels;
using Pso.Dispatch;
using Xunit;

namespace Pso.Tests;

/// <summary>Publishing to PSO Channels from ASP.NET Core: the same message, Dispatch event and refusals as the Spring starter.</summary>
public sealed class ChannelsTests
{
    // the declaration `pso channels:enable` writes (dispatch/channels.events.json)
    internal const string Declaration = """
        { "events": [ { "name": "channels.publish", "version": 1, "channel": "channels-events", "key": "channel", "compatibility": "full",
          "schema": {"type":"object","required":["v","id","type","channel","ts","source","payload"],"additionalProperties":false,"properties":{"v":{"type":"integer"},"id":{"type":"string"},"type":{"type":"string"},"channel":{"type":"string"},"ts":{"type":"string"},"correlationId":{"type":"string"},"source":{"type":"string"},"payload":{"type":"object"}}} } ] }
        """;

    private static async Task<WebApplication> Host()
    {
        var events = Directory.CreateTempSubdirectory("pso-channels").FullName;
        File.WriteAllText(Path.Combine(events, "channels.events.json"), Declaration);
        var env = new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "billing", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory", ["PSO_LOG_FORMAT"] = "text" };
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        var pso = b.AddPso(PsoSettings.FromEnvironment(env));
        pso.EventsDirectory = events;
        var app = b.Build();
        app.UsePso();
        await app.StartAsync();
        return app;
    }

    [Fact]
    public async Task AChannelEventTravelsAsTheDeclaredDispatchEventWithThisServiceAsSource()
    {
        await using var app = await Host();
        var channels = app.Services.GetRequiredService<IPsoChannels>();
        var id = await channels.PublishAsync("products", "billing.product-created", new { productId = "p-1", sku = "SKU-1" });
        var adapter = (MemoryAdapter)app.Services.GetRequiredService<DispatchRuntime>().Adapter;
        var (channel, bytes, _) = Assert.Single(adapter.Published);
        Assert.Equal("channels-events", channel);
        var env = Envelope.Parse(bytes);
        Assert.Equal("channels.publish", env.Type);
        Assert.Equal("billing", env.Source);
        var m = env.Payload!;
        Assert.Equal(id, (string)m["id"]!);
        Assert.Equal("products", (string)m["channel"]!);
        Assert.Equal("billing.product-created", (string)m["type"]!);
        Assert.Equal("billing", (string)m["source"]!);
        Assert.Equal(1, (int)m["v"]!);
        Assert.Equal("SKU-1", (string)m["payload"]!["sku"]!);
        await app.StopAsync();
    }

    [Theory]
    [InlineData("candidate.{id}", "candidate.updated", "PSO_CHANNEL_INVALID_CHANNEL")]
    [InlineData("Products", "candidate.updated", "PSO_CHANNEL_INVALID_CHANNEL")]
    [InlineData("products", "Product Created", "PSO_CHANNEL_INVALID_EVENT")]
    public void InvalidChannelsAndEventTypesAreRefusedBeforeAnythingIsSent(string channel, string type, string code)
    {
        var e = Assert.Throws<ChannelPublishException>(() => PsoChannels.Message("billing", channel, type, new { a = 1 }));
        Assert.Equal(code, e.Code);
    }

    [Fact]
    public void ThePayloadMustBeAnObjectWithinTheSizeLimit()
    {
        Assert.Equal("PSO_CHANNEL_INVALID_PAYLOAD", Assert.Throws<ChannelPublishException>(() => PsoChannels.Message("billing", "products", "a.b", new[] { 1, 2 })).Code);
        Assert.Equal("PSO_CHANNEL_PAYLOAD_TOO_LARGE", Assert.Throws<ChannelPublishException>(() => PsoChannels.Message("billing", "products", "a.b", new { s = new string('x', 40_000) })).Code);
        var m = PsoChannels.Message("billing", "products.p1", "a.b", JsonNode.Parse("{\"x\":1}")!, id: "evt-12345678");
        Assert.Equal("evt-12345678", (string)m["id"]!);
    }
}
