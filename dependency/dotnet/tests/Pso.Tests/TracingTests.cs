using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Pso.Dispatch;
using Pso.Observability;
using Xunit;

namespace Pso.Tests;

public sealed class TraceRecorder : IDispatchHandler<JsonNode>
{
    public static readonly ConcurrentQueue<string?> TraceIds = new();
    public Task HandleAsync(JsonNode payload, ConsumeContext ctx, CancellationToken ct) { TraceIds.Enqueue(Activity.Current?.TraceId.ToHexString()); return Task.CompletedTask; }
}

/// <summary>OpenTelemetry tracing of the .NET runtime: the rules shared by every PSO runtime and Dispatch producer -> consumer propagation.</summary>
public sealed class TracingTests
{
    [Fact]
    public void ConfigurationRules()
    {
        var p = new List<string>();
        var s = TracingSettings.Load(new Dictionary<string, string> { ["OTEL_EXPORTER_OTLP_ENDPOINT"] = "http://collector:4318", ["OTEL_EXPORTER_OTLP_HEADERS"] = "x-key=abc" }, "orders", false, p);
        Assert.Empty(p);
        Assert.Equal("http://collector:4318/", s.Endpoint!.ToString());
        Assert.Equal("abc", s.Headers["x-key"]);
        Assert.Null(TracingSettings.Load(new Dictionary<string, string>(), "orders", true, p).Endpoint); // no collector: local tracing only
        foreach (var (env, production) in new[] {
            (new Dictionary<string, string> { ["OTEL_EXPORTER_OTLP_ENDPOINT"] = "http://collector.example:4318" }, true),
            (new Dictionary<string, string> { ["OTEL_EXPORTER_OTLP_ENDPOINT"] = "https://u:p@c:4318" }, false),
            (new Dictionary<string, string> { ["OTEL_EXPORTER_OTLP_PROTOCOL"] = "grpc" }, false),
            (new Dictionary<string, string> { ["OTEL_EXPORTER_OTLP_HEADERS"] = "bad header" }, false) })
        {
            var q = new List<string>();
            TracingSettings.Load(env, "orders", production, q);
            Assert.NotEmpty(q);
        }
        Assert.DoesNotContain("abc", s.ToString()); // collector credentials never reach a log line
    }

    [Fact]
    public async Task ADispatchConsumerSpanIsAChildOfTheProducerSpan()
    {
        var spans = new ConcurrentBag<Activity>();
        using var listener = new ActivityListener { ShouldListenTo = a => a.Name == "Pso.Dispatch", Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded, ActivityStopped = spans.Add };
        ActivitySource.AddActivityListener(listener);
        var events = Directory.CreateTempSubdirectory("pso-tracing").FullName;
        File.WriteAllText(Path.Combine(events, "orders.events.json"), """{ "events": [ { "name": "orders.placed", "version": 1, "channel": "orders-t" } ] }""");
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        var pso = b.AddPso(PsoSettings.FromEnvironment(new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory", ["PSO_LOG_FORMAT"] = "text" }));
        pso.EventsDirectory = events;
        pso.AddHandler<TraceRecorder, JsonNode>("orders.placed");
        var app = b.Build();
        app.UsePso();
        await app.StartAsync();
        var rt = app.Services.GetRequiredService<DispatchRuntime>();
        using (var request = new Activity("request").SetParentId("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01").Start()) // an incoming request with a caller trace
            await rt.PublishAsync("orders.placed", JsonNode.Parse("""{"orderId":"o-1"}""")!);
        var end = DateTime.UtcNow.AddSeconds(10);
        while (TraceRecorder.TraceIds.IsEmpty && DateTime.UtcNow < end) await Task.Delay(20);
        await app.StopAsync();
        var producer = Assert.Single(spans, a => a.Kind == ActivityKind.Producer && (string?)a.GetTagItem("messaging.destination.name") == "orders-t");
        var consumer = Assert.Single(spans, a => a.Kind == ActivityKind.Consumer && (string?)a.GetTagItem("messaging.destination.name") == "orders-t");
        var env = Envelope.Parse(((MemoryAdapter)rt.Adapter).Published.First().Body);
        Assert.Equal(producer.Id, env.Traceparent); // the envelope carries the producer span
        Assert.Equal(producer.SpanId, consumer.ParentSpanId);
        Assert.Equal("4bf92f3577b34da6a3ce929d0e0e4736", producer.TraceId.ToHexString());
        Assert.Equal("4bf92f3577b34da6a3ce929d0e0e4736", consumer.TraceId.ToHexString());
        Assert.Equal("4bf92f3577b34da6a3ce929d0e0e4736", Assert.Single(TraceRecorder.TraceIds)); // the handler runs inside the consumer span
        Assert.Equal("orders-t process", consumer.DisplayName);
    }
}
