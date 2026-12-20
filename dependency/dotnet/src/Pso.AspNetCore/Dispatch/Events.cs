using System.Text.Json;
using System.Text.Json.Nodes;

namespace Pso.Dispatch;

/// <summary>One declared event (a <c>dispatch/*.events.json</c> entry, the format of every non-Node runtime).</summary>
public sealed record EventDecl(string Name, int Version, string Channel, JsonObject? Schema = null, string Compatibility = "full", int[]? Accepts = null, bool Publish = true, string? Key = null, string? From = null)
{
    public int[] AcceptedVersions => Accepts ?? [];

    /// <summary>The partition / ordering key: the dotted payload path <see cref="Key"/> names.</summary>
    public string? KeyOf(JsonNode? payload)
    {
        if (Key is null) return null;
        JsonNode? v = payload;
        foreach (var part in Key.Split('.')) v = v is JsonObject o ? o[part] : null;
        if (v is null) return null;
        var s = v is JsonValue jv && jv.TryGetValue<string>(out var str) ? str : v.ToJsonString();
        return s.Length == 0 ? null : s;
    }
}

/// <summary>The declared events of one service, by name (the highest declared version is the one published).</summary>
public sealed class EventRegistry
{
    private readonly Dictionary<string, EventDecl> _byName = new(StringComparer.Ordinal);

    public void Add(EventDecl d)
    {
        if (_byName.TryGetValue(d.Name, out var prev) && prev.Version >= d.Version)
        {
            if (prev.Version == d.Version) throw new DispatchException("PSO_DISPATCH_EVENT_DUPLICATE", $"event \"{d.Name}\" is declared more than once");
            return;
        }
        _byName[d.Name] = d;
    }

    public EventDecl? Get(string name) => _byName.GetValueOrDefault(name);
    public IReadOnlyList<EventDecl> All => [.. _byName.Values.OrderBy(e => e.Name, StringComparer.Ordinal)];

    /// <summary>Loads every <c>*.events.json</c> of a directory; every problem is reported together.</summary>
    public static EventRegistry FromDirectory(string dir)
    {
        var reg = new EventRegistry();
        if (!Directory.Exists(dir)) return reg;
        var problems = new List<string>();
        var decls = new List<EventDecl>();
        foreach (var f in Directory.GetFiles(dir, "*.events.json").OrderBy(x => x, StringComparer.Ordinal))
        {
            var name = Path.GetFileName(f);
            JsonNode? doc;
            try { doc = JsonNode.Parse(File.ReadAllText(f)); }
            catch (Exception ex) when (ex is JsonException or IOException) { problems.Add($"{name}: cannot be read ({ex.GetType().Name})"); continue; }
            if (doc?["events"] is not JsonArray items) { problems.Add($"{name}: expected {{\"events\": [...]}}"); continue; }
            var bad = Problems(items, $"{name}: ");
            problems.AddRange(bad);
            if (bad.Count > 0) continue;
            foreach (var e in items.OfType<JsonObject>())
                decls.Add(new EventDecl((string)e["name"]!, (int)Schema.AsDouble(e["version"]!), (string)e["channel"]!, e["schema"]?.DeepClone() as JsonObject, (string?)e["compatibility"] ?? "full",
                    e["accepts"] is JsonArray a ? a.Select(x => (int)Schema.AsDouble(x!)).ToArray() : null, e["publish"] is not JsonValue pv || pv.GetValueKind() != JsonValueKind.False, (string?)e["key"], (string?)e["from"]));
        }
        if (problems.Count > 0) throw new DispatchException("PSO_DISPATCH_DECLARATION", "invalid event declarations:\n - " + string.Join("\n - ", problems));
        foreach (var d in decls) reg.Add(d);
        return reg;
    }

    public static List<string> Problems(JsonArray items, string where = "")
    {
        var p = new List<string>();
        var seen = new HashSet<string>();
        var channels = new Dictionary<string, string>();
        foreach (var item in items)
        {
            if (item is not JsonObject e) { p.Add($"{where}an event must be an object"); continue; }
            var name = e["name"] is JsonValue nv && nv.TryGetValue<string>(out var n) ? n : null;
            var at = $"{where}event \"{name}\"";
            if (name is null || !Envelope.IsEventName(name)) p.Add($"{at}: invalid name (dotted lower-case, e.g. users.created)");
            var versionOk = Schema.IsInteger(e["version"]) && Schema.AsDouble(e["version"]!) >= 1;
            if (!versionOk) p.Add($"{at}: version must be an integer >= 1");
            var channel = e["channel"] is JsonValue cv && cv.TryGetValue<string>(out var c) ? c : null;
            if (channel is null || !Envelope.IsChannelName(channel)) p.Add($"{at}: invalid channel");
            var key = $"{name}@{e["version"]?.ToJsonString()}";
            if (!seen.Add(key)) p.Add($"{at}: declared twice with version {e["version"]?.ToJsonString()}");
            if (e["compatibility"] is JsonNode comp && !new[] { "backward", "forward", "full", "none" }.Contains((string?)comp)) p.Add($"{at}: unknown compatibility policy");
            if (e["accepts"] is JsonNode acc && (acc is not JsonArray aa || aa.Any(v => !Schema.IsInteger(v) || Schema.AsDouble(v!) < 1 || (versionOk && Schema.AsDouble(v!) >= Schema.AsDouble(e["version"]!))))) p.Add($"{at}: accepts must list older versions");
            if (e.ContainsKey("schema")) p.AddRange(Schema.SchemaProblems(e["schema"]).Select(x => $"{at}: {x}"));
            if (e["from"] is JsonNode fr && (fr is not JsonValue fv || !fv.TryGetValue<string>(out var fromName) || !DispatchTrust.IsServiceName(fromName))) p.Add($"{at}: from must name a service (lower-case, e.g. orders-service)");
            if (e["from"] is not null && !(e["publish"] is JsonValue pf && pf.GetValueKind() == JsonValueKind.False)) p.Add($"{at}: from names the publisher of an event this service only consumes: it needs publish: false");
            if (name is not null && channel is not null)
            {
                if (channels.TryGetValue(name, out var prev) && prev != channel) p.Add($"event \"{name}\" is declared on two channels (\"{prev}\" and \"{channel}\")");
                channels[name] = channel;
            }
        }
        return p;
    }
}
