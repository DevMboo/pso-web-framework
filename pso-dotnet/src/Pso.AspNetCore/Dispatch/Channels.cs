using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Pso.Observability;

namespace Pso.Channels;

/// <summary>A channel event was refused before anything was sent (the same codes as the Spring starter).</summary>
public sealed class ChannelPublishException(string code, string message, Exception? inner = null) : Exception(message, inner)
{
    public string Code { get; } = code;
}

/// <summary>
/// Publishing to PSO Channels (browsers) through Dispatch, as the Spring starter does: the channel event is the payload of the declared
/// Dispatch event <c>channels.publish</c>, whose envelope carries this service's name as <c>source</c>. The orchestrator checks that source
/// against the channel's <c>publishers</c> list and delivers the event to the subscribed browsers. Nothing here knows an orchestrator address.
/// </summary>
public static partial class PsoChannels
{
    /// <summary>The Dispatch event that carries channel events (declared in <c>dispatch/channels.events.json</c> by <c>pso channels:enable</c>).</summary>
    public const string DispatchEvent = "channels.publish";
    public const int DefaultMaxPayloadBytes = 32 * 1024;

    [GeneratedRegex(@"^[a-z][a-z0-9_-]{0,63}(\.[A-Za-z0-9_-]{1,64}){0,7}\z")] private static partial Regex ChannelName();
    [GeneratedRegex(@"^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*\z")] private static partial Regex EventType();
    [GeneratedRegex(@"^[A-Za-z0-9_.:-]{8,100}\z")] private static partial Regex EventId();
    [GeneratedRegex(@"^[A-Za-z0-9._-]{8,64}\z")] private static partial Regex CorrelationId();

    /// <summary>The validated channel message: <c>{v, id, type, channel, ts, correlationId?, source, payload}</c>.</summary>
    public static JsonObject Message(string source, string channel, string type, object payload, string? id = null, string? correlationId = null, int maxPayloadBytes = DefaultMaxPayloadBytes)
    {
        if (string.IsNullOrEmpty(channel) || !ChannelName().IsMatch(channel))
            throw new ChannelPublishException("PSO_CHANNEL_INVALID_CHANNEL", "the channel must be a concrete name such as candidate.c1 (lower-case first segment, then [A-Za-z0-9_-] segments): patterns and placeholders are not publishable");
        if (string.IsNullOrEmpty(type) || type.Length > 100 || !EventType().IsMatch(type))
            throw new ChannelPublishException("PSO_CHANNEL_INVALID_EVENT", "the event type must be dotted lower-case, for example candidate.updated");
        if (id is not null && !EventId().IsMatch(id))
            throw new ChannelPublishException("PSO_CHANNEL_INVALID_EVENT", "the event id must be 8-100 characters of [A-Za-z0-9_.:-]");
        JsonNode? body;
        try { body = payload is JsonNode n ? n.DeepClone() : JsonSerializer.SerializeToNode(payload, Pso.Dispatch.DispatchRuntime.PayloadJson); }
        catch (Exception e) when (e is NotSupportedException or JsonException or InvalidOperationException) { throw new ChannelPublishException("PSO_CHANNEL_INVALID_PAYLOAD", "the payload cannot be serialized to JSON", e); }
        if (body is not JsonObject obj)
            throw new ChannelPublishException("PSO_CHANNEL_INVALID_PAYLOAD", "the payload must serialize to a JSON object (use a record or class as the event contract)");
        if (Encoding.UTF8.GetByteCount(obj.ToJsonString()) > maxPayloadBytes)
            throw new ChannelPublishException("PSO_CHANNEL_PAYLOAD_TOO_LARGE", $"the payload exceeds {maxPayloadBytes} bytes");
        var m = new JsonObject
        {
            ["v"] = 1,
            ["id"] = id ?? Guid.NewGuid().ToString(),
            ["type"] = type,
            ["channel"] = channel,
            ["ts"] = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", System.Globalization.CultureInfo.InvariantCulture),
        };
        var correlation = correlationId ?? Correlation.Current;
        if (correlation is not null && CorrelationId().IsMatch(correlation)) m["correlationId"] = correlation;
        m["source"] = source;
        m["payload"] = obj;
        return m;
    }
}

/// <summary>Inject it to publish channel events. Durable events go through the transactional outbox (<c>outbox.AddChannelEvent</c> in Pso.EntityFrameworkCore).</summary>
public interface IPsoChannels
{
    /// <summary>The validated message for <see cref="PsoChannels.DispatchEvent"/>, with this service as source (what the outbox stores).</summary>
    JsonObject Message(string channel, string type, object payload, string? id = null);

    /// <summary>Best effort: sent now through Dispatch (lost if the broker is down). Returns the channel event id.</summary>
    Task<string> PublishAsync(string channel, string type, object payload, string? id = null, CancellationToken ct = default);
}

internal sealed class PsoChannelPublisher(PsoSettings settings, IServiceProvider services) : IPsoChannels
{
    public JsonObject Message(string channel, string type, object payload, string? id = null) => PsoChannels.Message(settings.Service, channel, type, payload, id);

    public async Task<string> PublishAsync(string channel, string type, object payload, string? id = null, CancellationToken ct = default)
    {
        var m = Message(channel, type, payload, id);
        var dispatch = services.GetService<Pso.Dispatch.IPsoDispatch>() ?? throw new ChannelPublishException("PSO_CHANNEL_TRANSPORT", "Dispatch is disabled (PSO_DISPATCH_ENABLED=false): channel events travel through Dispatch");
        try { await dispatch.PublishAsync(PsoChannels.DispatchEvent, m, new Pso.Dispatch.PublishOptions(Key: channel), ct); }
        catch (Pso.Dispatch.DispatchException e) { throw new ChannelPublishException("PSO_CHANNEL_TRANSPORT", $"Dispatch refused the channel event ({e.Code}): is \"{PsoChannels.DispatchEvent}\" declared (dispatch/channels.events.json, `pso channels:enable`) and the provider enabled?", e); }
        return (string)m["id"]!;
    }
}
