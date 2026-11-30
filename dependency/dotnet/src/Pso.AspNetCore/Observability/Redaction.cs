using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging.Console;
using Microsoft.Extensions.Options;

namespace Pso.Observability;

/// <summary>The redaction rules of every PSO runtime: JWTs, bearer / basic credentials, credentials in URLs, password|secret|token|api_key pairs.</summary>
public static partial class Redaction
{
    public const string Redacted = "[REDACTED]";

    [GeneratedRegex(@"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")]
    private static partial Regex Jwt();

    [GeneratedRegex(@"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}", RegexOptions.IgnoreCase)]
    private static partial Regex Bearer();

    [GeneratedRegex(@"\b([a-z][a-z0-9+.-]*://)([^\s/:@]+):([^\s/@]+)@", RegexOptions.IgnoreCase)]
    private static partial Regex UrlCredentials();

    [GeneratedRegex(@"\b(password|passwd|secret|token|api[-_]?key)=([^\s&;,]+)", RegexOptions.IgnoreCase)]
    private static partial Regex Pair();

    public static string Apply(string? text)
    {
        if (string.IsNullOrEmpty(text)) return text ?? "";
        var o = Jwt().Replace(text, Redacted);
        o = Bearer().Replace(o, m => $"{m.Groups[1].Value} {Redacted}");
        o = UrlCredentials().Replace(o, m => $"{m.Groups[1].Value}{Redacted}@");
        return Pair().Replace(o, m => $"{m.Groups[1].Value}={Redacted}");
    }
}

/// <summary>
/// One redacted JSON object per line (<c>ts, level, logger, message, service, correlationId, traceId</c> + the structured state), the
/// shape of every PSO runtime's logs. Registered as the console formatter "pso".
/// </summary>
public sealed class PsoJsonFormatter : ConsoleFormatter
{
    private readonly string _service;

    public PsoJsonFormatter(IOptions<PsoSettings> settings) : base("pso") => _service = settings.Value.Service;

    public override void Write<TState>(in LogEntry<TState> entry, IExternalScopeProvider? scopeProvider, TextWriter textWriter)
    {
        var message = entry.Formatter?.Invoke(entry.State, entry.Exception);
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms, new JsonWriterOptions { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping }))
        {
            w.WriteStartObject();
            w.WriteString("ts", DateTimeOffset.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", System.Globalization.CultureInfo.InvariantCulture));
            w.WriteString("level", entry.LogLevel switch { LogLevel.Trace or LogLevel.Debug => "debug", LogLevel.Information => "info", LogLevel.Warning => "warning", LogLevel.Error => "error", _ => "critical" });
            w.WriteString("logger", entry.Category);
            w.WriteString("message", Redaction.Apply(message));
            w.WriteString("service", _service);
            if (Correlation.Current is string cid) w.WriteString("correlationId", cid);
            if (Correlation.CurrentTraceparent is string tp && tp.Split('-') is { Length: 4 } parts) w.WriteString("traceId", parts[1]);
            if (entry.State is IReadOnlyList<KeyValuePair<string, object?>> kvs)
                foreach (var (k, v) in kvs)
                {
                    if (k == "{OriginalFormat}" || k is "ts" or "level" or "logger" or "message" or "service") continue;
                    var name = k.Length > 0 ? char.ToLowerInvariant(k[0]) + k[1..] : k;
                    switch (v)
                    {
                        case null: w.WriteNull(name); break;
                        case int or long or double or decimal or float: w.WriteNumber(name, Convert.ToDouble(v, System.Globalization.CultureInfo.InvariantCulture)); break;
                        case bool b: w.WriteBoolean(name, b); break;
                        default: w.WriteString(name, Redaction.Apply(Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture))); break;
                    }
                }
            if (entry.Exception is not null)
            {
                w.WriteString("error", entry.Exception.GetType().Name);
                w.WriteString("stack", Redaction.Apply(entry.Exception.ToString()));
            }
            w.WriteEndObject();
        }
        textWriter.WriteLine(System.Text.Encoding.UTF8.GetString(ms.ToArray()));
    }
}
