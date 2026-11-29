using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Pso.Json;

namespace Pso.Dispatch;

/// <summary>
/// The payload schema language of PSO Dispatch: the closed JSON Schema subset every runtime implements identically (type, properties,
/// required, additionalProperties, enum, items, minimum, maximum, minLength, maxLength, minItems, maxItems, pattern, description, title).
/// </summary>
public static class Schema
{
    private static readonly HashSet<string> Keywords = ["type", "properties", "required", "additionalProperties", "enum", "items", "minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "pattern", "description", "title"];
    private static readonly HashSet<string> Types = ["string", "number", "integer", "boolean", "object", "array", "null"];

    public static bool IsInteger(JsonNode? n) => n is JsonValue v && v.GetValueKind() == JsonValueKind.Number && Math.Floor(AsDouble(v)) == AsDouble(v) && !double.IsInfinity(AsDouble(v));

    public static double AsDouble(JsonNode n)
    {
        var v = (JsonValue)n;
        if (v.TryGetValue<double>(out var d)) return d;
        if (v.TryGetValue<long>(out var l)) return l;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<decimal>(out var m)) return (double)m;
        return v.GetValue<JsonElement>().GetDouble();
    }

    public static string TypeOf(JsonNode? v) => v switch
    {
        null => "null",
        JsonArray => "array",
        JsonObject => "object",
        JsonValue jv => jv.GetValueKind() switch
        {
            JsonValueKind.String => "string",
            JsonValueKind.True or JsonValueKind.False => "boolean",
            JsonValueKind.Null => "null",
            JsonValueKind.Number => IsInteger(jv) ? "integer" : "number",
            _ => "unknown",
        },
        _ => "unknown",
    };

    private static List<string> TypeList(JsonNode? t) => t switch
    {
        null => [],
        JsonArray a => a.Select(x => x is JsonValue v && v.TryGetValue<string>(out var s) ? s : "?").ToList(),
        JsonValue v when v.TryGetValue<string>(out var s) => [s],
        _ => ["?"],
    };

    public static List<string> SchemaProblems(JsonNode? s, string path = "$")
    {
        if (s is not JsonObject o) return [$"{path}: a schema must be an object"];
        var p = new List<string>();
        foreach (var (k, _) in o) if (!Keywords.Contains(k)) p.Add($"{path}: unsupported keyword \"{k}\"");
        foreach (var t in TypeList(o["type"])) if (!Types.Contains(t)) p.Add($"{path}: unknown type \"{t}\"");
        if (o.ContainsKey("properties"))
        {
            if (o["properties"] is not JsonObject props) p.Add($"{path}.properties must be an object");
            else foreach (var (k, v) in props) p.AddRange(SchemaProblems(v, $"{path}.{k}"));
        }
        if (o.ContainsKey("items")) p.AddRange(SchemaProblems(o["items"], $"{path}[]"));
        if (o.ContainsKey("required") && (o["required"] is not JsonArray req || req.Any(x => x is not JsonValue xv || xv.GetValueKind() != JsonValueKind.String))) p.Add($"{path}.required must be a list of names");
        if (o["pattern"] is JsonValue pv && pv.TryGetValue<string>(out var pat))
        {
            try { _ = new Regex(pat, RegexOptions.ECMAScript); } catch (ArgumentException) { p.Add($"{path}.pattern is not a valid expression"); }
        }
        return p;
    }

    private static bool Same(JsonNode? a, JsonNode? b) => Canonical.Serialize(a) == Canonical.Serialize(b);

    /// <summary>The validation problems of a value (empty when valid). Paths never include the offending values.</summary>
    public static List<string> Validate(JsonObject s, JsonNode? value, string path = "$")
    {
        var p = new List<string>();
        if (s.ContainsKey("type"))
        {
            var ts = TypeList(s["type"]);
            var actual = TypeOf(value);
            if (!ts.Any(t => t == actual || (t == "number" && actual == "integer"))) return [$"{path}: expected {string.Join("|", ts)}, got {actual}"];
        }
        if (s["enum"] is JsonArray en && !en.Any(x => Same(x, value))) p.Add($"{path}: not one of the allowed values");
        if (value is JsonValue sv && sv.GetValueKind() == JsonValueKind.String)
        {
            var str = sv.GetValue<string>();
            if (s["minLength"] is JsonNode mn && str.Length < AsDouble(mn)) p.Add($"{path}: shorter than {Canonical.FormatNumber(AsDouble(mn))}");
            if (s["maxLength"] is JsonNode mx && str.Length > AsDouble(mx)) p.Add($"{path}: longer than {Canonical.FormatNumber(AsDouble(mx))}");
            // ECMAScript regular-expression semantics, like the TypeScript reference ($ = end of input only)
            if (s["pattern"] is JsonValue pt && pt.TryGetValue<string>(out var pat) && !Regex.IsMatch(str, pat, RegexOptions.ECMAScript, TimeSpan.FromMilliseconds(100))) p.Add($"{path}: does not match the required pattern");
        }
        if (value is JsonValue nv && nv.GetValueKind() == JsonValueKind.Number)
        {
            var d = AsDouble(nv);
            if (s["minimum"] is JsonNode mn && d < AsDouble(mn)) p.Add($"{path}: below {Canonical.FormatNumber(AsDouble(mn))}");
            if (s["maximum"] is JsonNode mx && d > AsDouble(mx)) p.Add($"{path}: above {Canonical.FormatNumber(AsDouble(mx))}");
        }
        if (value is JsonArray arr)
        {
            if (s["minItems"] is JsonNode mn && arr.Count < AsDouble(mn)) p.Add($"{path}: fewer than {Canonical.FormatNumber(AsDouble(mn))} items");
            if (s["maxItems"] is JsonNode mx && arr.Count > AsDouble(mx)) p.Add($"{path}: more than {Canonical.FormatNumber(AsDouble(mx))} items");
            if (s["items"] is JsonObject items) for (var i = 0; i < arr.Count; i++) p.AddRange(Validate(items, arr[i], $"{path}[{i}]"));
        }
        if (value is JsonObject obj)
        {
            if (s["required"] is JsonArray req) foreach (var r in req) { var name = (string)r!; if (!obj.ContainsKey(name)) p.Add($"{path}.{name}: is required"); }
            var props = s["properties"] as JsonObject;
            var noExtra = s["additionalProperties"] is JsonValue ap && ap.GetValueKind() == JsonValueKind.False;
            foreach (var (k, v) in obj)
            {
                if (props?[k] is JsonObject sub) p.AddRange(Validate(sub, v, $"{path}.{k}"));
                else if (noExtra) p.Add($"{path}.{k}: is not allowed");
            }
        }
        return p;
    }
}
