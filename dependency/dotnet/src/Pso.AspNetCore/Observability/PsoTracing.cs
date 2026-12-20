using System.Diagnostics;
using Microsoft.Extensions.DependencyInjection;
using OpenTelemetry.Exporter;
using OpenTelemetry.Resources;
using OpenTelemetry.Trace;

namespace Pso.Observability;

/// <summary>
/// Tracing configuration, the one every PSO runtime reads: <c>OTEL_EXPORTER_OTLP_ENDPOINT</c> turns export on (spans go to
/// <c>&lt;endpoint&gt;/v1/traces</c>); without it spans are still created and propagated (log lines carry their trace id) and nothing is sent.
/// <c>OTEL_EXPORTER_OTLP_PROTOCOL</c> http/protobuf (default) or http/json, <c>OTEL_EXPORTER_OTLP_HEADERS</c>, <c>OTEL_SERVICE_NAME</c>,
/// <c>PSO_OTEL_TRACES=false</c>; in production a remote endpoint must be https.
/// </summary>
public sealed record TracingSettings(string ServiceName, Uri? Endpoint, string Protocol, IReadOnlyDictionary<string, string> Headers, bool Enabled)
{
    public static TracingSettings Load(IReadOnlyDictionary<string, string> e, string service, bool production, List<string> problems)
    {
        string Get(string k, string d = "") => e.TryGetValue(k, out var v) && v.Length > 0 ? v : d;
        Uri? endpoint = null;
        var raw = Get("OTEL_EXPORTER_OTLP_ENDPOINT");
        if (raw.Length > 0)
        {
            if (!Uri.TryCreate(raw, UriKind.Absolute, out endpoint) || endpoint.Scheme is not ("http" or "https")) { problems.Add("OTEL_EXPORTER_OTLP_ENDPOINT must be an http:// or https:// URL"); endpoint = null; }
            else if (endpoint.UserInfo.Length > 0) problems.Add("OTEL_EXPORTER_OTLP_ENDPOINT must not contain credentials; use OTEL_EXPORTER_OTLP_HEADERS");
            else if (production && endpoint.Scheme == "http" && !endpoint.IsLoopback) problems.Add("in production a remote OTLP endpoint must use https://");
        }
        var protocol = Get("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf");
        if (protocol is not ("http/protobuf" or "http/json")) problems.Add("OTEL_EXPORTER_OTLP_PROTOCOL must be \"http/protobuf\" or \"http/json\" (gRPC is not supported)");
        var headers = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var part in Get("OTEL_EXPORTER_OTLP_HEADERS").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var i = part.IndexOf('=');
            if (i < 1 || !part[..i].All(c => char.IsAsciiLetterOrDigit(c) || c == '-')) { problems.Add("OTEL_EXPORTER_OTLP_HEADERS must look like name=value,name2=value2"); break; }
            headers[part[..i]] = part[(i + 1)..];
        }
        var logs = Get("PSO_OTEL_LOGS").Trim().ToLowerInvariant();
        if (logs is not ("" or "true" or "false")) problems.Add("PSO_OTEL_LOGS must be \"true\" or \"false\"");
        return new TracingSettings(Get("OTEL_SERVICE_NAME", service), endpoint, protocol, headers, !string.Equals(Get("PSO_OTEL_TRACES", "true"), "false", StringComparison.OrdinalIgnoreCase))
            { Logs = logs == "true" };
    }

    /// <summary>PSO_OTEL_LOGS=true: the log lines are exported too (to <c>&lt;endpoint&gt;/v1/logs</c>), only when an endpoint is configured.</summary>
    public bool Logs { get; init; }
    public bool ExportsLogs => Endpoint is not null && Logs;

    public override string ToString() => $"TracingSettings {{ ServiceName = {ServiceName}, Export = {Endpoint is not null && Enabled} }}"; // headers may hold credentials
}

public static class PsoTracing
{
    /// <summary>The source of the Dispatch producer and consumer spans.</summary>
    public static readonly ActivitySource Dispatch = new("Pso.Dispatch", "0.3.0");

    /// <summary>
    /// OpenTelemetry for the service: server spans (ASP.NET Core instrumentation; query strings are not recorded), client spans of HttpClient
    /// (W3C traceparent injected), Dispatch spans, and OTLP export when an endpoint is configured. Health and metrics endpoints are not traced.
    /// </summary>
    internal static IServiceCollection AddPsoTracing(this IServiceCollection services, PsoSettings s)
    {
        var t = s.Tracing;
        services.AddOpenTelemetry()
            .AddPsoLogExport(t) // PSO_OTEL_LOGS=true (PsoLogExport.cs); nothing is registered otherwise
            .ConfigureResource(r => r.AddService(t.ServiceName, serviceNamespace: "pso"))
            .WithTracing(b =>
            {
                b.SetSampler(new ParentBasedSampler(new AlwaysOnSampler()))
                 .AddSource(Dispatch.Name)
                 .AddAspNetCoreInstrumentation(o =>
                 {
                     o.Filter = ctx => !ctx.Request.Path.StartsWithSegments("/health") && !ctx.Request.Path.StartsWithSegments("/metrics");
                     o.RecordException = false; // exception messages can carry user data: the problem's code is in the logs
                 })
                 .AddHttpClientInstrumentation(o => o.RecordException = false);
                if (t.Endpoint is not null && t.Enabled)
                {
                    b.AddOtlpExporter(o =>
                    {
                        o.Endpoint = new Uri(t.Endpoint.ToString().TrimEnd('/') + "/v1/traces");
                        o.Protocol = OtlpExportProtocol.HttpProtobuf; // http/json is accepted in the configuration and exported as protobuf by this SDK
                        o.TimeoutMilliseconds = 5000;
                        if (t.Headers.Count > 0) o.Headers = string.Join(",", t.Headers.Select(h => $"{h.Key}={h.Value}"));
                    });
                }
            });
        return services;
    }

    /// <summary>W3C context of an envelope's trace (default when absent or invalid: a new trace).</summary>
    internal static ActivityContext ParentOf(string? traceparent, string? tracestate) =>
        traceparent is not null && ActivityContext.TryParse(traceparent, tracestate, isRemote: true, out var ctx) ? ctx : default;
}
