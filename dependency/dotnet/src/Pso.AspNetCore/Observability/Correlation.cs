using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace Pso.Observability;

/// <summary>
/// Correlation id and W3C trace context of the current request: an incoming X-Correlation-ID of 8-64 characters from [A-Za-z0-9._-] is
/// kept, anything else replaced by a new UUID; <c>traceparent</c> is continued (new span id) or started. When OpenTelemetry (or any
/// ActivityListener) is active, the current <see cref="Activity"/> is the trace that is propagated.
/// </summary>
public static class Correlation
{
    private static readonly Regex Safe = new("^[A-Za-z0-9._-]{8,64}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex Traceparent = new("^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})\\z", RegexOptions.CultureInvariant);
    private static readonly AsyncLocal<string?> CurrentId = new();
    private static readonly AsyncLocal<string?> CurrentTrace = new();
    internal const string ItemKey = "pso.correlationId";

    public static string Accept(string? incoming) => incoming is not null && Safe.IsMatch(incoming) ? incoming : Guid.NewGuid().ToString();

    public static string Continue(string? incoming)
    {
        var m = Traceparent.Match(incoming ?? "");
        if (m.Success && m.Groups[2].Value != new string('0', 32) && m.Groups[3].Value != new string('0', 16) && m.Groups[1].Value != "ff")
            return $"00-{m.Groups[2].Value}-{Hex(8)}-{m.Groups[4].Value}";
        return $"00-{Hex(16)}-{Hex(8)}-01";
    }

    private static string Hex(int bytes) => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(bytes));

    /// <summary>The correlation id of the current request (or of the Dispatch message being handled).</summary>
    public static string? Current => CurrentId.Value;

    public static string? CurrentTraceparent
    {
        get
        {
            var a = Activity.Current;
            if (a is not null && a.IdFormat == ActivityIdFormat.W3C) return a.Id;
            return CurrentTrace.Value;
        }
    }

    public static string Of(HttpContext http) => http.Items[ItemKey] as string ?? CurrentId.Value ?? Guid.NewGuid().ToString();

    /// <summary>Sets the ambient values (the PSO middleware per request, the Dispatch runtime per message); dispose to restore.</summary>
    public static IDisposable Begin(string correlationId, string? traceparent)
    {
        var prevId = CurrentId.Value;
        var prevTrace = CurrentTrace.Value;
        CurrentId.Value = correlationId;
        CurrentTrace.Value = traceparent;
        return new Restore(() => { CurrentId.Value = prevId; CurrentTrace.Value = prevTrace; });
    }

    private sealed class Restore(Action a) : IDisposable
    {
        public void Dispose() => a();
    }
}
