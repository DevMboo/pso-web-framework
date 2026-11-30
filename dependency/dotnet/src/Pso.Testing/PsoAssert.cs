using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Pso.Testing;

/// <summary>A failed PSO assertion. Test runners report it as a failure; its message carries the PSO structured comparison.</summary>
public sealed class PsoAssertionException : Exception
{
    public IReadOnlyList<Difference> Differences { get; }

    public PsoAssertionException(string message, object? expected, object? actual, IReadOnlyList<Difference>? differences = null, string? code = null, bool withValues = true)
        : base(Format(message, expected, actual, differences ?? [], code, withValues)) => Differences = differences ?? [];

    private static string Format(string message, object? expected, object? actual, IReadOnlyList<Difference> d, string? code, bool withValues)
    {
        var lines = d.Take(8).Select(x => $"  {x.Path}: expected {x.Expected ?? "(absent)"}, actual {x.Actual ?? "(absent)"}").ToList();
        if (d.Count == 0 && withValues) lines = [$"  Expected: {Diff.Show(expected, 300)}", $"  Actual:   {Diff.Show(actual, 300)}"];
        if (d.Count > 8) lines.Add($"  ... {d.Count - 8} more");
        return string.Join('\n', [message, .. lines, Diff.Encode(message, withValues ? Diff.Show(expected, 2000) : null, withValues ? Diff.Show(actual, 2000) : null, d, code)]);
    }
}

/// <summary>
/// PSO assertions. They complement xUnit's Assert (which stays available): values are compared as JSON and a failure lists every differing
/// path with typed expected and actual values. Argument order follows xUnit: expected first, actual second.
/// </summary>
public static class PsoAssert
{
    /// <summary>Deep structural equality (as JSON); the failure lists every differing path ($.status, $.items[2].price, ...).</summary>
    public static void Equivalent(object? expected, object? actual, string message = "the value is not the expected one")
    {
        var d = Diff.Values(expected, actual);
        if (d.Count > 0) throw new PsoAssertionException(message, expected, actual, d);
    }

    /// <summary><paramref name="actual"/> has at least the properties of <paramref name="expected"/> with equal values (an anonymous object is fine).</summary>
    public static void Matches(object expected, object? actual, string message = "the value does not match the expected shape")
    {
        static JsonNode? Subset(JsonNode? e, JsonNode? a) => e is JsonObject eo && a is JsonObject ao
            ? new JsonObject(eo.Where(p => ao.ContainsKey(p.Key)).Select(p => KeyValuePair.Create(p.Key, Subset(p.Value, ao[p.Key])?.DeepClone())))
            : a?.DeepClone();
        var e = Diff.ToNode(expected);
        Equivalent(e, Subset(e, Diff.ToNode(actual)), message);
    }

    /// <summary>The action throws <typeparamref name="T"/> (or a subclass). Returns it.</summary>
    public static T Throws<T>(Action action, string? message = null) where T : Exception
    {
        try { action(); }
        catch (T e) { return e; }
        catch (Exception e) { throw new PsoAssertionException(message ?? $"expected {typeof(T).Name}, another exception was thrown", typeof(T).Name, $"{e.GetType().Name}: {e.Message}"); }
        throw new PsoAssertionException(message ?? $"expected {typeof(T).Name} to be thrown", typeof(T).Name, "no exception was thrown");
    }

    /// <summary>The asynchronous operation throws <typeparamref name="T"/> (or a subclass). Returns it.</summary>
    public static async Task<T> ThrowsAsync<T>(Func<Task> action, string? message = null) where T : Exception
    {
        try { await action(); }
        catch (T e) { return e; }
        catch (Exception e) { throw new PsoAssertionException(message ?? $"expected {typeof(T).Name}, another exception was thrown", typeof(T).Name, $"{e.GetType().Name}: {e.Message}"); }
        throw new PsoAssertionException(message ?? $"expected {typeof(T).Name} to be thrown", typeof(T).Name, "no exception was thrown");
    }

    /// <summary>The status (and JSON body, when given) of an HTTP response. Returns the parsed body.</summary>
    public static async Task<JsonNode?> ResponseAsync(HttpResponseMessage response, HttpStatusCode status, object? json = null)
    {
        var text = await response.Content.ReadAsStringAsync();
        JsonNode? body = null;
        try { body = text.Length == 0 ? null : JsonNode.Parse(text); } catch (JsonException) { body = JsonValue.Create(text.Length > 500 ? text[..500] : text); }
        if (response.StatusCode != status)
            throw new PsoAssertionException($"HTTP status {(int)response.StatusCode}, expected {(int)status}", (int)status, (int)response.StatusCode,
                [new("status", "changed", ((int)status).ToString(), ((int)response.StatusCode).ToString()), .. (body is JsonObject o && o["code"] is { } c ? new[] { new Difference("$.code", "changed", null, c.ToJsonString()) } : [])]);
        if (json is not null) Equivalent(json, body, "the response body is not the expected one");
        return body;
    }

    /// <summary>An RFC 9457 problem as every PSO runtime writes it: status, application/problem+json, type, title and a matching status member.</summary>
    public static async Task<JsonObject> ProblemAsync(HttpResponseMessage response, HttpStatusCode status, string? code = null)
    {
        var body = await ResponseAsync(response, status);
        var ct = response.Content.Headers.ContentType?.MediaType;
        if (ct != "application/problem+json") throw new PsoAssertionException($"content type is {ct ?? "(missing)"}", "application/problem+json", ct ?? "(missing)");
        var p = body as JsonObject ?? throw new PsoAssertionException("the problem body is not a JSON object", "an RFC 9457 problem", body);
        var d = new List<Difference>();
        if (p["type"]?.GetValueKind() != JsonValueKind.String) d.Add(new("$.type", "missing", "a type URI"));
        if (p["title"]?.GetValueKind() != JsonValueKind.String) d.Add(new("$.title", "missing", "a title"));
        if (p["status"]?.GetValueKind() != JsonValueKind.Number || p["status"]!.GetValue<int>() != (int)status) d.Add(new("$.status", "changed", ((int)status).ToString(), p["status"]?.ToJsonString() ?? "(absent)"));
        if (code is not null && p["code"]?.GetValue<string>() != code) d.Add(new("$.code", "changed", JsonSerializer.Serialize(code), p["code"]?.ToJsonString() ?? "(absent)"));
        if (d.Count > 0) throw new PsoAssertionException("the response is not the expected RFC 9457 problem", new { status = (int)status, code }, p, d);
        return p;
    }
}
