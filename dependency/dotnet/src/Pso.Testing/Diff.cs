using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Pso.Testing;

/// <summary>One difference between expected and actual at a JSON path ($ is the whole value). Same shape in every PSO testing library.</summary>
public sealed record Difference(string Path, string Kind, string? Expected = null, string? Actual = null);

/// <summary>
/// Expected-versus-actual comparison and redaction with the semantics of the other PSO testing libraries. Values are compared as JSON
/// (System.Text.Json, web defaults: the shape an API returns). The structured result travels in the failure message as one line,
/// <c>PSO-DIFF: &lt;base64url JSON&gt;</c>, which <c>pso test</c> reads; any runner shows the text above it.
/// </summary>
public static partial class Diff
{
    public const string Marker = "PSO-DIFF:";
    private static readonly JsonSerializerOptions Web = new(JsonSerializerDefaults.Web);

    [GeneratedRegex(@"pass(word|wd)?|secret|token|api[-_]?key|authori[sz]ation|cookie|private[-_]?key|credential|client[-_]?secret|signing[-_]?key", RegexOptions.IgnoreCase)]
    private static partial Regex SensitiveKey();

    private static readonly (Regex Re, string By)[] Rules =
    [
        (new Regex(@"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"), "[redacted private key]"),
        (new Regex(@"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}"), "$1 [redacted]"),
        (new Regex(@"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b"), "[redacted jwt]"),
        (new Regex("(\"?(?:password|passwd|secret|token|access_token|refresh_token|id_token|client_secret|api[-_]?key|authorization)\"?\\s*[:=]\\s*\"?)(?!(?:Bearer|Basic) )[^\"&,\\s}]{1,512}", RegexOptions.IgnoreCase), "$1[redacted]"),
        (new Regex(@"([a-z][a-z0-9+.-]*://[^:/\s@]+:)[^@\s/]+@", RegexOptions.IgnoreCase), "$1[redacted]@"),
    ];

    public static string Redact(string text)
    {
        foreach (var (re, by) in Rules) text = re.Replace(text, by);
        return text;
    }

    public static JsonNode? ToNode(object? v) => v switch { null => null, JsonNode n => n, JsonElement e => JsonNode.Parse(e.GetRawText()), string s => JsonValue.Create(s), _ => JsonSerializer.SerializeToNode(v, v.GetType(), Web) };

    public static string Show(object? v, int limit = 200)
    {
        var s = Redact(v is JsonNode n ? n.ToJsonString() : ToNode(v)?.ToJsonString() ?? "null");
        return s.Length > limit ? $"{s[..limit]}... ({s.Length} characters)" : s;
    }

    private static string KindOf(JsonNode? n) => n switch { null => "null", JsonObject => "object", JsonArray => "array", JsonValue v => v.GetValueKind() switch { JsonValueKind.String => "string", JsonValueKind.Number => "number", JsonValueKind.True or JsonValueKind.False => "boolean", _ => "null" }, _ => "unknown" };

    public static List<Difference> Values(object? expected, object? actual, int limit = 50, int maxDepth = 32)
    {
        var outList = new List<Difference>();
        void Walk(JsonNode? e, JsonNode? a, string path, int depth, bool sensitive)
        {
            if (outList.Count >= limit || JsonNode.DeepEquals(e, a)) return;
            string Val(JsonNode? x) => sensitive ? "[redacted]" : Show(x);
            var (ke, ka) = (KindOf(e), KindOf(a));
            if (ke != ka) { outList.Add(new(path, "type", $"{Val(e)} ({ke})", $"{Val(a)} ({ka})")); return; }
            if (depth >= maxDepth) { outList.Add(new(path, "changed", "[nested deeper than the comparison limit]", "[nested deeper than the comparison limit]")); return; }
            switch (e)
            {
                case JsonArray ea when a is JsonArray aa:
                    for (var i = 0; i < Math.Max(ea.Count, aa.Count) && outList.Count < limit; i++)
                    {
                        var p = $"{path}[{i}]";
                        if (i >= aa.Count) outList.Add(new(p, "missing", Val(ea[i])));
                        else if (i >= ea.Count) outList.Add(new(p, "unexpected", null, Val(aa[i])));
                        else Walk(ea[i], aa[i], p, depth + 1, sensitive);
                    }
                    return;
                case JsonObject eo when a is JsonObject ao:
                    foreach (var k in eo.Select(x => x.Key).Concat(ao.Select(x => x.Key)).Distinct())
                    {
                        var p = Regex.IsMatch(k, "^[A-Za-z_$][A-Za-z0-9_$]*$") ? $"{path}.{k}" : $"{path}[{JsonSerializer.Serialize(k)}]";
                        var sens = sensitive || SensitiveKey().IsMatch(k);
                        string V2(JsonNode? x) => sens ? "[redacted]" : Show(x);
                        if (!ao.ContainsKey(k)) outList.Add(new(p, "missing", V2(eo[k])));
                        else if (!eo.ContainsKey(k)) outList.Add(new(p, "unexpected", null, V2(ao[k])));
                        else Walk(eo[k], ao[k], p, depth + 1, sens);
                    }
                    return;
                default:
                    outList.Add(new(path, "changed", Val(e), Val(a)));
                    return;
            }
        }
        Walk(ToNode(expected), ToNode(actual), "$", 0, false);
        return outList;
    }

    public static string Encode(string message, string? expected, string? actual, IReadOnlyList<Difference>? differences, string? code = null)
    {
        var o = new JsonObject { ["v"] = 1, ["message"] = message };
        if (expected is not null) o["expected"] = expected;
        if (actual is not null) o["actual"] = actual;
        if (differences is { Count: > 0 }) o["differences"] = new JsonArray(differences.Select(d => (JsonNode)new JsonObject { ["path"] = d.Path, ["kind"] = d.Kind, ["expected"] = d.Expected, ["actual"] = d.Actual }).ToArray());
        if (code is not null) o["code"] = code;
        return $"{Marker} {Convert.ToBase64String(Encoding.UTF8.GetBytes(o.ToJsonString())).TrimEnd('=').Replace('+', '-').Replace('/', '_')}";
    }
}
