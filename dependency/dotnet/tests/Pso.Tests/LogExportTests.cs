using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Pso.Observability;
using Xunit;

namespace Pso.Tests;

/// <summary>Opt-in OTLP log export (PSO_OTEL_LOGS=true): what reaches a local collector, redacted like the printed lines; nothing without the flag.</summary>
public sealed class LogExportTests
{
    /// <summary>A local OTLP/HTTP collector that records every POST (path, body).</summary>
    private sealed class Collector : IDisposable
    {
        private readonly HttpListener _l = new();
        public ConcurrentQueue<(string Path, byte[] Body)> Posts { get; } = new();
        public string Url { get; }

        public Collector()
        {
            var probe = new TcpListener(IPAddress.Loopback, 0);
            probe.Start();
            var port = ((IPEndPoint)probe.LocalEndpoint).Port;
            probe.Stop();
            Url = $"http://127.0.0.1:{port}";
            _l.Prefixes.Add(Url + "/");
            _l.Start();
            _ = Task.Run(async () =>
            {
                while (_l.IsListening)
                {
                    HttpListenerContext ctx;
                    try { ctx = await _l.GetContextAsync(); } catch (Exception) { return; }
                    using var ms = new MemoryStream();
                    await ctx.Request.InputStream.CopyToAsync(ms);
                    Posts.Enqueue((ctx.Request.Url!.AbsolutePath, ms.ToArray()));
                    ctx.Response.StatusCode = 200;
                    ctx.Response.ContentType = "application/x-protobuf";
                    ctx.Response.Close();
                }
            });
        }

        public void Dispose() { try { _l.Stop(); _l.Close(); } catch (Exception) { /* closing */ } }
    }

    // ---- a minimal protobuf reader: ExportLogsServiceRequest -> ResourceLogs(2) -> ScopeLogs(2) -> LogRecord
    private static IEnumerable<(int Field, int Wire, ulong Number, byte[] Bytes)> Fields(byte[] b)
    {
        var i = 0;
        ulong Varint() { ulong v = 0; var shift = 0; while (true) { var x = b[i++]; v |= (ulong)(x & 0x7f) << shift; if (x < 0x80) return v; shift += 7; } }
        while (i < b.Length)
        {
            var tag = Varint();
            var (field, wire) = ((int)(tag >> 3), (int)(tag & 7));
            switch (wire)
            {
                case 0: yield return (field, wire, Varint(), []); break;
                case 1: yield return (field, wire, BitConverter.ToUInt64(b, i), []); i += 8; break;
                case 5: yield return (field, wire, BitConverter.ToUInt32(b, i), []); i += 4; break;
                case 2: { var n = (int)Varint(); yield return (field, wire, 0, b[i..(i + n)]); i += n; break; }
                default: throw new InvalidDataException($"wire type {wire}");
            }
        }
    }

    private static string? AnyValue(byte[] b)
    {
        foreach (var f in Fields(b))
            return f.Field switch { 1 => Encoding.UTF8.GetString(f.Bytes), 2 => (f.Number != 0).ToString(), 3 => ((long)f.Number).ToString(System.Globalization.CultureInfo.InvariantCulture), _ => null };
        return null;
    }

    private sealed record Record(int Severity, string? Body, string TraceId, string SpanId, Dictionary<string, string?> Attributes);

    private static IEnumerable<Record> Records(byte[] request)
    {
        foreach (var rl in Fields(request).Where(f => f.Field == 1))
            foreach (var sl in Fields(rl.Bytes).Where(f => f.Field == 2))
                foreach (var lr in Fields(sl.Bytes).Where(f => f.Field == 2))
                {
                    int severity = 0; string? body = null; string trace = "", span = "";
                    var attrs = new Dictionary<string, string?>();
                    foreach (var f in Fields(lr.Bytes))
                    {
                        if (f.Field == 2) severity = (int)f.Number;
                        else if (f.Field == 5) body = AnyValue(f.Bytes);
                        else if (f.Field == 9) trace = Convert.ToHexStringLower(f.Bytes);
                        else if (f.Field == 10) span = Convert.ToHexStringLower(f.Bytes);
                        else if (f.Field == 6)
                        {
                            string? k = null, v = null;
                            foreach (var kv in Fields(f.Bytes)) { if (kv.Field == 1) k = Encoding.UTF8.GetString(kv.Bytes); else if (kv.Field == 2) v = AnyValue(kv.Bytes); }
                            if (k is not null) attrs[k] = v;
                        }
                    }
                    yield return new Record(severity, body, trace, span, attrs);
                }
    }

    private static async Task<WebApplication> StartApp(Dictionary<string, string> env)
    {
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        b.AddPso(PsoSettings.FromEnvironment(env));
        var app = b.Build();
        app.UsePso();
        await app.StartAsync();
        return app;
    }

    private const string Trace = "4bf92f3577b34da6a3ce929d0e0e4736", Span = "00f067aa0ba902b7";

    private static string LogLines(WebApplication app)
    {
        var log = app.Services.GetRequiredService<ILoggerFactory>().CreateLogger("orders.payments");
        string span;
        using (var a = new Activity("request").SetParentId($"00-{Trace}-{Span}-01").Start())
        {
            span = a.SpanId.ToHexString();
            log.LogWarning("payment refused for {OrderId} token=s3cr3tvalue123 Authorization: Bearer abcdefghijklmnop {Callback}", "o-42", "https://user:hunter2pass@pay.example/cb");
            log.LogError(new InvalidOperationException("boom password=letmein99"), "charge failed {Attempt}", 3);
        }
        log.LogInformation("an info line {Count}", 7);
        log.LogDebug("a debug line below the level");
        return span;
    }

    [Fact]
    public async Task LogLinesAreExportedRedactedWithTheirTraceAndSeverity()
    {
        using var collector = new Collector();
        var app = await StartApp(new() { ["PSO_SERVICE_NAME"] = "orders", ["OTEL_EXPORTER_OTLP_ENDPOINT"] = collector.Url, ["PSO_OTEL_LOGS"] = "true" });
        var span = LogLines(app);
        await app.StopAsync();
        await app.DisposeAsync(); // flushes the batch
        var end = DateTime.UtcNow.AddSeconds(15);
        while (!collector.Posts.Any(p => p.Path == "/v1/logs") && DateTime.UtcNow < end) await Task.Delay(50);
        var posts = collector.Posts.Where(p => p.Path == "/v1/logs").ToList();
        Assert.NotEmpty(posts);
        var raw = Encoding.UTF8.GetString([.. posts.SelectMany(p => p.Body)]);
        foreach (var secret in new[] { "s3cr3tvalue123", "abcdefghijklmnop", "hunter2pass", "letmein99" }) Assert.DoesNotContain(secret, raw);
        var records = posts.SelectMany(p => Records(p.Body)).ToList();

        var warn = Assert.Single(records, r => r.Body?.Contains("payment refused for o-42", StringComparison.Ordinal) == true);
        Assert.Equal(13, warn.Severity);
        Assert.Contains("token=[REDACTED]", warn.Body);
        Assert.Contains("Bearer [REDACTED]", warn.Body);
        Assert.Equal(Trace, warn.TraceId);
        Assert.Equal(span, warn.SpanId); // the span the line was logged in (a child of the caller's)
        Assert.Equal("o-42", warn.Attributes["orderId"]);
        Assert.Equal("https://[REDACTED]@pay.example/cb", warn.Attributes["callback"]);
        Assert.False(warn.Attributes.ContainsKey("{OriginalFormat}"));

        var error = Assert.Single(records, r => r.Body == "charge failed 3");
        Assert.Equal(17, error.Severity);
        Assert.Equal("3", error.Attributes["attempt"]);
        Assert.Equal("InvalidOperationException", error.Attributes["exception.type"]);
        Assert.Contains("password=[REDACTED]", error.Attributes["exception.stacktrace"]);
        Assert.False(error.Attributes.ContainsKey("exception.message"));

        var info = Assert.Single(records, r => r.Body == "an info line 7");
        Assert.Equal(9, info.Severity);
        Assert.Equal("", info.TraceId.Trim('0'));
        Assert.DoesNotContain(records, r => r.Body?.Contains("debug line", StringComparison.Ordinal) == true); // the level filter of the printed lines
    }

    [Theory]
    [InlineData(null)]
    [InlineData("false")]
    public async Task NothingIsRegisteredOrSentWithoutTheFlag(string? flag)
    {
        using var collector = new Collector();
        var env = new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders", ["OTEL_EXPORTER_OTLP_ENDPOINT"] = collector.Url };
        if (flag is not null) env["PSO_OTEL_LOGS"] = flag;
        var app = await StartApp(env);
        Assert.DoesNotContain(app.Services.GetServices<ILoggerProvider>(), p => p.GetType().FullName!.Contains("OpenTelemetry", StringComparison.Ordinal));
        Assert.Null(app.Services.GetService<OpenTelemetry.Logs.LoggerProvider>());
        LogLines(app);
        await app.StopAsync();
        await app.DisposeAsync();
        await Task.Delay(1500);
        Assert.DoesNotContain(collector.Posts, p => p.Path == "/v1/logs");
    }

    [Fact]
    public async Task TheFlagWithoutAnEndpointExportsNothingAndABadValueIsAConfigurationProblem()
    {
        var app = await StartApp(new() { ["PSO_SERVICE_NAME"] = "orders", ["PSO_OTEL_LOGS"] = "true" });
        Assert.Null(app.Services.GetService<OpenTelemetry.Logs.LoggerProvider>());
        await app.StopAsync();
        await app.DisposeAsync();
        var p = new List<string>();
        Assert.True(TracingSettings.Load(new Dictionary<string, string> { ["OTEL_EXPORTER_OTLP_ENDPOINT"] = "http://c:4318", ["PSO_OTEL_LOGS"] = "TRUE" }, "orders", false, p).ExportsLogs);
        Assert.Empty(p);
        TracingSettings.Load(new Dictionary<string, string> { ["PSO_OTEL_LOGS"] = "yes" }, "orders", false, p);
        Assert.Equal("PSO_OTEL_LOGS must be \"true\" or \"false\"", Assert.Single(p));
        Assert.Throws<PsoConfigurationException>(() => PsoSettings.FromEnvironment(new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders", ["PSO_OTEL_LOGS"] = "1" }));
    }
}
