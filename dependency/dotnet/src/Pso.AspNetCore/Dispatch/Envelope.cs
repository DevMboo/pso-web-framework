using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Pso.Json;

namespace Pso.Dispatch;

/// <summary>A Dispatch failure with a stable code (the same PSO_DISPATCH_* codes as every other runtime).</summary>
public sealed class DispatchException(string code, string message, Exception? inner = null) : Exception(message, inner)
{
    public string Code { get; } = code;
}

/// <summary>The canonical PSO Dispatch envelope, version 1: identical bytes in TypeScript, Java, C#, PHP and Python.</summary>
public sealed record Envelope(string Id, string Type, int Version, string Source, string OccurredAt, string CorrelationId, JsonNode? Payload,
    string? CausationId = null, string? Traceparent = null, string? Tracestate = null)
{
    public const int MaxBytes = 1_048_576;
    private const int MaxMetaLength = 256, MaxDepth = 32;
    private static readonly string[] Fields = ["envelopeVersion", "id", "type", "version", "source", "occurredAt", "correlationId", "causationId", "trace", "contentType", "payload"];
    private static readonly Regex IdRx = new("^[A-Za-z0-9._:-]{1,128}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex TypeRx = new("^[a-z][a-z0-9]*(\\.[a-z][a-z0-9-]*)+\\z", RegexOptions.CultureInvariant);
    private static readonly Regex SourceRx = new("^[a-z][a-z0-9]*(-[a-z0-9]+)*\\z", RegexOptions.CultureInvariant);
    private static readonly Regex TimeRx = new("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?Z\\z", RegexOptions.CultureInvariant);
    private static readonly Regex TraceRx = new("^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex ChannelRx = new("^[a-z][a-z0-9]*([._-][a-z0-9]+)*\\z", RegexOptions.CultureInvariant);

    public static bool IsEventName(string s) => TypeRx.IsMatch(s);
    public static bool IsChannelName(string s) => s.Length <= 100 && ChannelRx.IsMatch(s);

    /// <summary>RFC 3339, UTC, millisecond precision (what <c>Date.toISOString</c> writes).</summary>
    public static string UtcNow(DateTimeOffset? now = null) => (now ?? DateTimeOffset.UtcNow).UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    public static Envelope Create(string type, int version, string source, JsonNode? payload, string? correlationId = null, string? causationId = null, string? traceparent = null, string? id = null)
    {
        var e = new Envelope(id ?? Guid.NewGuid().ToString(), type, version, source, UtcNow(), correlationId ?? Guid.NewGuid().ToString(), payload, causationId, traceparent);
        var bad = Problems(e.ToWire());
        if (bad.Count > 0) throw new DispatchException("PSO_DISPATCH_ENVELOPE_INVALID", "invalid envelope: " + string.Join("; ", bad));
        return e;
    }

    public JsonObject ToWire()
    {
        var o = new JsonObject { ["envelopeVersion"] = 1, ["id"] = Id, ["type"] = Type, ["version"] = Version, ["source"] = Source, ["occurredAt"] = OccurredAt, ["correlationId"] = CorrelationId };
        if (CausationId is not null) o["causationId"] = CausationId;
        if (Traceparent is not null)
        {
            var t = new JsonObject { ["traceparent"] = Traceparent };
            if (Tracestate is not null) t["tracestate"] = Tracestate;
            o["trace"] = t;
        }
        o["contentType"] = "application/json";
        o["payload"] = Payload?.DeepClone();
        return o;
    }

    /// <summary>Canonical bytes: envelope members in the fixed order, payload keys sorted (the bytes a signature covers).</summary>
    public byte[] Serialize()
    {
        var wire = ToWire();
        var bad = Problems(wire);
        if (bad.Count > 0) throw new DispatchException("PSO_DISPATCH_ENVELOPE_INVALID", "invalid envelope: " + string.Join("; ", bad));
        var payload = wire["payload"];
        wire.Remove("payload");
        var head = Canonical.Serialize(wire);
        var text = head[..^1] + ",\"payload\":" + Canonical.Serialize(payload, sortKeys: true) + "}";
        var bytes = Encoding.UTF8.GetBytes(text);
        if (bytes.Length > MaxBytes) throw new DispatchException("PSO_DISPATCH_ENVELOPE_TOO_LARGE", $"envelope exceeds {MaxBytes} bytes");
        return bytes;
    }

    public static Envelope Parse(ReadOnlySpan<byte> raw, int maxBytes = MaxBytes)
    {
        if (raw.Length > maxBytes) throw new DispatchException("PSO_DISPATCH_ENVELOPE_TOO_LARGE", $"message exceeds {maxBytes} bytes");
        JsonNode? v;
        try { v = Canonical.Parse(raw); }
        catch (Exception ex) when (ex is System.Text.Json.JsonException or ArgumentException or InvalidOperationException) { throw new DispatchException("PSO_DISPATCH_ENVELOPE_INVALID", "message is not valid JSON", ex); }
        var bad = Problems(v);
        if (bad.Count > 0) throw new DispatchException("PSO_DISPATCH_ENVELOPE_INVALID", "invalid envelope: " + string.Join("; ", bad));
        var o = (JsonObject)v!;
        var trace = o["trace"] as JsonObject;
        return new Envelope((string)o["id"]!, (string)o["type"]!, (int)Schema.AsDouble(o["version"]!), (string)o["source"]!, (string)o["occurredAt"]!, (string)o["correlationId"]!,
            o["payload"]?.DeepClone(), (string?)o["causationId"], (string?)trace?["traceparent"], (string?)trace?["tracestate"]);
    }

    private static int Depth(JsonNode? n, int d = 0)
    {
        if (d > MaxDepth) return d;
        return n switch
        {
            JsonArray a => a.Count == 0 ? d : a.Max(x => Depth(x, d + 1)),
            JsonObject o => o.Count == 0 ? d : o.Max(kv => Depth(kv.Value, d + 1)),
            _ => d,
        };
    }

    /// <summary>The problems of an envelope (empty when valid). Unknown members are refused: metadata cannot smuggle data.</summary>
    public static List<string> Problems(JsonNode? e)
    {
        var p = new List<string>();
        if (e is not JsonObject o) return ["envelope must be a JSON object"];
        foreach (var (k, _) in o) if (!Fields.Contains(k)) p.Add($"unknown field \"{k}\"");
        if (!(Schema.IsInteger(o["envelopeVersion"]) && Schema.AsDouble(o["envelopeVersion"]!) == 1)) p.Add("envelopeVersion must be 1");
        void Str(string k, Regex rx, bool required = true)
        {
            if (!o.ContainsKey(k)) { if (required) p.Add($"{k} is required"); return; }
            var v = o[k];
            if (v is not JsonValue jv || !jv.TryGetValue<string>(out var s) || s.Length > MaxMetaLength || !rx.IsMatch(s)) p.Add($"{k} is invalid");
        }
        Str("id", IdRx); Str("type", TypeRx); Str("source", SourceRx); Str("occurredAt", TimeRx); Str("correlationId", IdRx); Str("causationId", IdRx, false);
        if (!Schema.IsInteger(o["version"]) || Schema.AsDouble(o["version"]!) < 1) p.Add("version must be an integer >= 1");
        if (o["contentType"] is not JsonValue ct || !ct.TryGetValue<string>(out var cts) || cts != "application/json") p.Add("contentType must be application/json");
        if (!o.ContainsKey("payload")) p.Add("payload is required");
        else if (Depth(o["payload"]) > MaxDepth) p.Add("payload is nested too deeply");
        if (o.ContainsKey("trace"))
        {
            if (o["trace"] is not JsonObject t) p.Add("trace must be an object");
            else
            {
                foreach (var (k, _) in t) if (k != "traceparent" && k != "tracestate") p.Add($"unknown trace field \"{k}\"");
                if (t["traceparent"] is not JsonValue tp || !tp.TryGetValue<string>(out var tps) || !TraceRx.IsMatch(tps)) p.Add("trace.traceparent is invalid");
                if (t.ContainsKey("tracestate") && (t["tracestate"] is not JsonValue ts || !ts.TryGetValue<string>(out var tss) || tss.Length > 512)) p.Add("trace.tracestate is invalid");
            }
        }
        return p;
    }
}
