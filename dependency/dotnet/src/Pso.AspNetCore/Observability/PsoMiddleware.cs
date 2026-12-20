using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Pso.Problems;

namespace Pso.Observability;

/// <summary>Token buckets with the PSO rate-limit rules shared by every runtime (continuous refill, Retry-After, bounded keys, LRU eviction).</summary>
public sealed class TokenBuckets(int maxKeys = 10_000, Func<double>? clock = null)
{
    private readonly Func<double> _clock = clock ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
    private readonly LinkedList<(string Key, double[] B)> _lru = new();
    private readonly Dictionary<string, LinkedListNode<(string Key, double[] B)>> _index = new(StringComparer.Ordinal);
    private readonly object _lock = new();

    public record struct Decision(bool Allowed, int Limit, long Remaining, long RetryAfter);

    public Decision Check(string key, int limit, int windowSeconds, int burst)
    {
        var refill = limit / (windowSeconds * 1000.0);
        lock (_lock)
        {
            var now = _clock();
            double[] b;
            if (_index.Remove(key, out var node)) { _lru.Remove(node); b = node.Value.B; }
            else
            {
                while (_index.Count >= maxKeys) { var first = _lru.First!; _lru.RemoveFirst(); _index.Remove(first.Value.Key); }
                b = [burst, now];
            }
            b[0] = Math.Min(burst, b[0] + (now - b[1]) * refill);
            b[1] = now;
            _index[key] = _lru.AddLast((key, b));
            if (b[0] >= 1) { b[0] -= 1; return new Decision(true, limit, (long)Math.Floor(b[0]), 0); }
            return new Decision(false, limit, 0, (long)Math.Ceiling((1 - b[0]) / refill / 1000.0));
        }
    }

    /// <summary>The peer, or (behind a trusted proxy) the rightmost X-Forwarded-For entry that is not itself a trusted proxy.</summary>
    public static string ClientAddress(string peer, IEnumerable<string> forwardedFor, IReadOnlyList<string> trustedProxies)
    {
        var nets = trustedProxies.Select(t => IPNetwork.TryParse(t.Trim().Contains('/') ? t.Trim() : t.Trim() + (t.Contains(':') ? "/128" : "/32"), out var n) ? n : (IPNetwork?)null).Where(n => n is not null).Select(n => n!.Value).ToList();
        static IPAddress? Norm(string s) => IPAddress.TryParse(s.Trim().Trim('[', ']'), out var a) ? (a.IsIPv4MappedToIPv6 ? a.MapToIPv4() : a) : null;
        var p = Norm(peer);
        var peerS = p?.ToString() ?? peer;
        bool Trusted(IPAddress a) => nets.Any(n => n.BaseAddress.AddressFamily == a.AddressFamily && n.Contains(a));
        if (nets.Count == 0 || p is null || !Trusted(p)) return peerS;
        foreach (var raw in forwardedFor.SelectMany(l => l.Split(',')).Reverse())
        {
            var a = Norm(raw);
            if (a is null) return peerS;
            if (!Trusted(a)) return a.ToString();
        }
        return peerS;
    }
}

/// <summary>Process-local request metrics in the Prometheus text format (<c>GET /metrics</c>); nothing is pushed anywhere.</summary>
public sealed class PsoMetrics(IOptions<PsoSettings> settings)
{
    private readonly ConcurrentDictionary<string, double> _counters = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, (long N, double Sum)> _sums = new(StringComparer.Ordinal);
    private readonly DateTimeOffset _started = DateTimeOffset.UtcNow;
    private readonly string _service = settings.Value.Service;
    public Func<IReadOnlyDictionary<string, double>>? Extra { get; set; }

    private string Labels(params (string K, string V)[] ls) =>
        "{" + string.Join(",", new[] { ("service", _service) }.Concat(ls).Select(l => $"{l.Item1}=\"{l.Item2.Replace("\\", "\\\\").Replace("\"", "\\\"")}\"")) + "}";

    public void Inc(string name, params (string K, string V)[] labels) => _counters.AddOrUpdate(name + Labels(labels), 1, (_, v) => v + 1);

    public void Observe(string name, double seconds, params (string K, string V)[] labels) =>
        _sums.AddOrUpdate(name + "\u0000" + Labels(labels), (1, seconds), (_, v) => (v.N + 1, v.Sum + seconds));

    public string Render()
    {
        var sb = new StringBuilder();
        sb.Append("pso_process_uptime_seconds").Append(Labels()).Append(' ').Append((DateTimeOffset.UtcNow - _started).TotalSeconds.ToString("0.000", CultureInfo.InvariantCulture)).Append('\n');
        foreach (var (k, v) in _counters.OrderBy(x => x.Key, StringComparer.Ordinal)) sb.Append(k).Append(' ').Append(v.ToString(CultureInfo.InvariantCulture)).Append('\n');
        foreach (var (k, v) in _sums.OrderBy(x => x.Key, StringComparer.Ordinal))
        {
            var parts = k.Split('\u0000');
            sb.Append(parts[0]).Append("_count").Append(parts[1]).Append(' ').Append(v.N.ToString(CultureInfo.InvariantCulture)).Append('\n');
            sb.Append(parts[0]).Append("_sum").Append(parts[1]).Append(' ').Append(v.Sum.ToString("0.000000", CultureInfo.InvariantCulture)).Append('\n');
        }
        foreach (var (k, v) in (Extra?.Invoke() ?? new Dictionary<string, double>()).OrderBy(x => x.Key, StringComparer.Ordinal))
            sb.Append(k).Append(Labels()).Append(' ').Append(v.ToString(CultureInfo.InvariantCulture)).Append('\n');
        foreach (var source in _gauges.ToArray())
            foreach (var (n, ls, v) in source().OrderBy(x => x.Name, StringComparer.Ordinal))
                sb.Append(n).Append(Labels(ls)).Append(' ').Append(v.ToString(CultureInfo.InvariantCulture)).Append('\n');
        foreach (var (name, source) in _typed.ToArray())
        {
            var series = source().ToList();
            if (series.Count == 0) continue; // nothing known: no series at all, never a zero
            sb.Append("# TYPE ").Append(name).Append(" gauge\n");
            foreach (var (ls, v) in series) sb.Append(name).Append(Labels(ls)).Append(' ').Append(v.ToString(CultureInfo.InvariantCulture)).Append('\n');
        }
        return sb.ToString();
    }

    private readonly ConcurrentQueue<(string Name, Func<IEnumerable<((string K, string V)[] Labels, double Value)>> Source)> _typed = new();

    /// <summary>A gauge family read at each scrape, printed with its <c># TYPE</c> line (e.g. the Dispatch backlog); no series when the source yields none.</summary>
    public void AddTypedGauges(string name, Func<IEnumerable<((string K, string V)[] Labels, double Value)>> source) => _typed.Enqueue((name, source));

    private readonly ConcurrentQueue<Func<IEnumerable<(string Name, (string K, string V)[] Labels, double Value)>>> _gauges = new();

    /// <summary>Adds values read at each scrape (e.g. the upstream circuit states), labelled like the counters.</summary>
    public void AddGauges(Func<IEnumerable<(string Name, (string K, string V)[] Labels, double Value)>> source) => _gauges.Enqueue(source);
}

/// <summary>Draining during graceful shutdown: new requests are refused (503 server_busy) while the ones in flight finish.</summary>
public sealed class PsoLifecycle
{
    public volatile bool Draining;
}

/// <summary>The PSO request pipeline: correlation and trace context, security headers, body and rate limits, access log, metrics.</summary>
public sealed class PsoMiddleware(RequestDelegate next, IOptions<PsoSettings> options, TokenBuckets buckets, PsoMetrics metrics, PsoLifecycle lifecycle, ILogger<PsoMiddleware> access)
{
    private static readonly string[] Unlimited = ["/health/live", "/health/ready", "/metrics"];

    public async Task InvokeAsync(HttpContext http)
    {
        var s = options.Value;
        var started = Stopwatch.GetTimestamp();
        var cid = Correlation.Accept(http.Request.Headers[s.CorrelationHeader].FirstOrDefault());
        var tp = Correlation.Continue(http.Request.Headers["traceparent"].FirstOrDefault());
        http.Items[Correlation.ItemKey] = cid;
        using var ambient = Correlation.Begin(cid, tp);
        using var scope = access.BeginScope(new Dictionary<string, object> { ["CorrelationId"] = cid });
        http.Response.OnStarting(() =>
        {
            var h = http.Response.Headers;
            h[s.CorrelationHeader] = cid;
            h.Remove("Server");
            h.XContentTypeOptions = "nosniff";
            if (!h.ContainsKey("Referrer-Policy")) h["Referrer-Policy"] = "no-referrer";
            if (!h.ContainsKey("X-Frame-Options")) h.XFrameOptions = "DENY";
            if (!h.ContainsKey("Cache-Control")) h.CacheControl = "no-store";
            return Task.CompletedTask;
        });
        var path = http.Request.Path.Value ?? "/";
        try
        {
            if (lifecycle.Draining && !Unlimited.Contains(path))
            {
                http.Response.Headers.RetryAfter = "1";
                http.Response.Headers.Connection = "close";
                await PsoProblemWriter.WriteAsync(http, "server_busy");
                return;
            }
            if (http.Request.ContentLength > s.MaxBodyBytes) { await PsoProblemWriter.WriteAsync(http, "payload_too_large"); return; }
            if (s.RateLimit.Enabled && !Unlimited.Contains(path))
            {
                var ip = TokenBuckets.ClientAddress(http.Connection.RemoteIpAddress?.ToString() ?? "0.0.0.0", http.Request.Headers["X-Forwarded-For"].Select(x => x ?? ""), s.RateLimit.TrustedProxies);
                var d = buckets.Check($"ip:{ip}", s.RateLimit.Limit, s.RateLimit.WindowSeconds, s.RateLimit.Burst);
                if (!d.Allowed)
                {
                    http.Response.Headers.RetryAfter = Math.Max(1, d.RetryAfter).ToString(CultureInfo.InvariantCulture);
                    http.Response.Headers["RateLimit-Limit"] = d.Limit.ToString(CultureInfo.InvariantCulture);
                    await PsoProblemWriter.WriteAsync(http, "too_many_requests");
                    return;
                }
            }
            var feature = http.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>();
            if (feature is { IsReadOnly: false }) feature.MaxRequestBodySize = s.MaxBodyBytes;
            await next(http);
        }
        finally
        {
            var elapsed = Stopwatch.GetElapsedTime(started).TotalSeconds;
            var route = (http.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText is string raw ? "/" + raw.TrimStart('/') : http.Response.StatusCode == 404 ? "(unmatched)" : path;
            metrics.Inc("pso_http_requests_total", ("method", http.Request.Method), ("route", route), ("status", http.Response.StatusCode.ToString(CultureInfo.InvariantCulture)));
            metrics.Observe("pso_http_request_duration_seconds", elapsed, ("method", http.Request.Method), ("route", route));
            if (!Unlimited.Contains(path))
                access.LogInformation("request {Method} {Path} {Status} {DurationMs}", http.Request.Method, path, http.Response.StatusCode, Math.Round(elapsed * 1000, 1));
        }
    }
}
