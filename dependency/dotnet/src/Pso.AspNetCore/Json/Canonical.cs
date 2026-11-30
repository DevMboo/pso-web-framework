using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Pso.Json;

/// <summary>
/// Canonical JSON: the exact bytes the TypeScript, Java, Python and PHP runtimes produce for the same value (ECMAScript
/// <c>JSON.stringify</c> rules): no whitespace; strings escape only <c>"</c>, <c>\</c> and control characters; numbers are IEEE 754
/// doubles written like <c>Number.prototype.toString</c>; object keys optionally sorted by UTF-16 code units. Exact money values
/// travel as strings ("12.50") or integer minor units: a JSON number is a double in every runtime.
/// </summary>
public static class Canonical
{
    public static string Serialize(JsonNode? node, bool sortKeys = false)
    {
        var sb = new StringBuilder();
        Write(node, sortKeys, sb);
        return sb.ToString();
    }

    public static void WriteString(string s, StringBuilder sb)
    {
        sb.Append('"');
        foreach (var ch in s)
        {
            switch (ch)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (ch < 0x20) sb.Append("\\u").Append(((int)ch).ToString("x4", CultureInfo.InvariantCulture));
                    else sb.Append(ch);
                    break;
            }
        }
        sb.Append('"');
    }

    /// <summary><c>Number.prototype.toString</c> of a double.</summary>
    public static string FormatNumber(double v)
    {
        if (double.IsNaN(v) || double.IsInfinity(v)) throw new ArgumentException("NaN and infinite numbers cannot be represented in JSON");
        if (v == 0) return "0";
        // "R" gives the shortest digits that round-trip, which are the digits ECMAScript's Number::toString uses
        var shortest = Math.Abs(v).ToString("R", CultureInfo.InvariantCulture).ToUpperInvariant();
        var parts = shortest.Split('E');
        var mant = parts[0];
        var exp = parts.Length == 2 ? int.Parse(parts[1], CultureInfo.InvariantCulture) : 0;
        var dot = mant.IndexOf('.');
        var fracLen = dot >= 0 ? mant.Length - dot - 1 : 0;
        // value = all * 10^(exp - fracLen); leading zeros change nothing, each trailing zero moves the exponent
        var all = mant.Replace(".", "").TrimStart('0');
        var digits = all.TrimEnd('0');
        var exponent = exp - fracLen + (all.Length - digits.Length);
        var k = digits.Length;
        var n = k + exponent; // ECMAScript: value = digits * 10^(n - k)
        string s;
        if (k <= n && n <= 21) s = digits + new string('0', n - k);
        else if (0 < n && n <= 21) s = digits[..n] + "." + digits[n..];
        else if (-6 < n && n <= 0) s = "0." + new string('0', -n) + digits;
        else
        {
            var e = n - 1;
            s = digits[..1] + (k > 1 ? "." + digits[1..] : "") + "e" + (e >= 0 ? "+" : "-") + Math.Abs(e).ToString(CultureInfo.InvariantCulture);
        }
        return (v < 0 ? "-" : "") + s;
    }

    private static int CompareUtf16(string a, string b) => string.CompareOrdinal(a, b); // ordinal on UTF-16 code units = Array.prototype.sort

    private static void Write(JsonNode? node, bool sortKeys, StringBuilder sb)
    {
        switch (node)
        {
            case null: sb.Append("null"); return;
            case JsonObject o:
                {
                    var items = o.ToList();
                    if (sortKeys) items.Sort((x, y) => CompareUtf16(x.Key, y.Key));
                    sb.Append('{');
                    var first = true;
                    foreach (var (k, v) in items)
                    {
                        if (!first) sb.Append(',');
                        first = false;
                        WriteString(k, sb);
                        sb.Append(':');
                        Write(v, sortKeys, sb);
                    }
                    sb.Append('}');
                    return;
                }
            case JsonArray a:
                sb.Append('[');
                for (var i = 0; i < a.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    Write(a[i], sortKeys, sb);
                }
                sb.Append(']');
                return;
            case JsonValue v:
                {
                    var el = v.GetValueKind();
                    switch (el)
                    {
                        case JsonValueKind.String: WriteString(v.GetValue<object>() is JsonElement je ? je.GetString()! : v.ToString(), sb); return;
                        case JsonValueKind.True: sb.Append("true"); return;
                        case JsonValueKind.False: sb.Append("false"); return;
                        case JsonValueKind.Null: sb.Append("null"); return;
                        case JsonValueKind.Number: sb.Append(FormatNumber(ToDouble(v))); return;
                        default: throw new ArgumentException($"unsupported JSON value {el}");
                    }
                }
        }
    }

    private static double ToDouble(JsonValue v)
    {
        if (v.TryGetValue<double>(out var d)) return d;
        if (v.TryGetValue<long>(out var l)) return l;
        if (v.TryGetValue<decimal>(out var m)) return (double)m;
        if (v.TryGetValue<JsonElement>(out var e)) return e.GetDouble();
        return double.Parse(v.ToJsonString(), CultureInfo.InvariantCulture);
    }

    /// <summary>Untrusted bytes to plain JSON data. "__proto__" members are dropped, like the TypeScript parser does.</summary>
    public static JsonNode? Parse(ReadOnlySpan<byte> utf8)
    {
        var node = JsonNode.Parse(utf8, new JsonNodeOptions { PropertyNameCaseInsensitive = false }, new JsonDocumentOptions { MaxDepth = 64, AllowTrailingCommas = false, CommentHandling = JsonCommentHandling.Disallow });
        Strip(node);
        return node;
    }

    private static void Strip(JsonNode? n)
    {
        if (n is JsonObject o)
        {
            o.Remove("__proto__");
            foreach (var (_, v) in o.ToList()) Strip(v);
        }
        else if (n is JsonArray a) foreach (var x in a) Strip(x);
    }

    /// <summary>String.prototype.length: UTF-16 code units (astral characters count twice), like every other runtime.</summary>
    public static int Utf16Length(string s) => s.Length;
}
