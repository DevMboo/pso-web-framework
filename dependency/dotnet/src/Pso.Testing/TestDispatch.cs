using Microsoft.Extensions.DependencyInjection;
using Pso.Dispatch;

namespace Pso.Testing;

/// <summary>
/// The service's REAL Dispatch runtime (its declared events, schemas, envelope, retries) on the in-process adapter
/// (<c>PSO_DISPATCH_ENABLED=true</c>, <c>PSO_DISPATCH_PROVIDER=memory</c> in the test host), with publication assertions. Broker
/// behaviour (Redis, RabbitMQ, Kafka) belongs to integration tests.
/// </summary>
public sealed class TestDispatch
{
    private readonly MemoryAdapter _adapter;
    private TestDispatch(MemoryAdapter adapter) => _adapter = adapter;

    /// <summary>The capture of a test host built with the memory provider.</summary>
    public static TestDispatch From(IServiceProvider services) =>
        new(services.GetRequiredService<DispatchRuntime>().Adapter as MemoryAdapter
            ?? throw new InvalidOperationException("TestDispatch needs the in-process adapter: set PSO_DISPATCH_ENABLED=true and PSO_DISPATCH_PROVIDER=memory in the test host"));

    /// <summary>Every event published (dead letters excluded), parsed with the real envelope parser.</summary>
    public IReadOnlyList<(string Channel, Envelope Envelope)> Published =>
        _adapter.Published.Where(m => !m.Channel.EndsWith(".dlq", StringComparison.Ordinal)).Select(m => (m.Channel, Envelope.Parse(m.Body))).ToList();

    public IReadOnlyList<(string Channel, Envelope Envelope)> AssertPublished(string type, object? payload = null, int times = 1)
    {
        var hits = Published.Where(e => e.Envelope.Type == type).ToList();
        if (hits.Count != times)
            throw new PsoAssertionException($"expected {times} \"{type}\" event(s), {hits.Count} published", times, hits.Count, [new($"events[type={type}].length", "changed", times.ToString(), hits.Count.ToString())]);
        if (payload is not null)
        {
            var d = Diff.Values(Diff.ToNode(payload), Subset(Diff.ToNode(payload), hits[^1].Envelope.Payload)).Select(x => x with { Path = "$.payload" + x.Path[1..] }).ToList();
            if (d.Count > 0) throw new PsoAssertionException($"the payload of \"{type}\" is not the expected one", payload, hits[^1].Envelope.Payload, d);
        }
        return hits;
    }

    public void AssertNothingPublished(string? type = null)
    {
        var hits = Published.Where(e => type is null || e.Envelope.Type == type).Select(e => e.Envelope.Type).ToList();
        if (hits.Count > 0) throw new PsoAssertionException($"expected no {(type is null ? "" : $"\"{type}\" ")}event, {hits.Count} published", 0, hits);
    }

    private static System.Text.Json.Nodes.JsonNode? Subset(System.Text.Json.Nodes.JsonNode? e, System.Text.Json.Nodes.JsonNode? a) =>
        e is System.Text.Json.Nodes.JsonObject eo && a is System.Text.Json.Nodes.JsonObject ao
            ? new System.Text.Json.Nodes.JsonObject(eo.Where(p => ao.ContainsKey(p.Key)).Select(p => KeyValuePair.Create(p.Key, Subset(p.Value, ao[p.Key])?.DeepClone())))
            : a?.DeepClone();
}
