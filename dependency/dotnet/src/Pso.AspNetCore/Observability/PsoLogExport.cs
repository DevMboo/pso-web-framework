using System.Globalization;
using Microsoft.Extensions.DependencyInjection;
using OpenTelemetry;
using OpenTelemetry.Exporter;
using OpenTelemetry.Logs;

namespace Pso.Observability;

/// <summary>
/// Opt-in OTLP export of the service's log lines (OTEL_EXPORTER_OTLP_ENDPOINT set AND PSO_OTEL_LOGS=true): the OpenTelemetry logging
/// provider with the OTLP exporter to <c>&lt;endpoint&gt;/v1/logs</c> (the headers and timeout of the traces), a bounded batch, and before it
/// <see cref="PsoLogRedactionProcessor"/>, which applies the redaction of the printed JSON lines to the body and the attributes. The level
/// filter is the one of the printed lines; trace and span ids come from the current Activity (the request or the dispatch handler). Without
/// the flag nothing is registered.
/// </summary>
public static class PsoLogExport
{
    internal static OpenTelemetryBuilder AddPsoLogExport(this OpenTelemetryBuilder otel, TracingSettings t)
    {
        if (!t.ExportsLogs) return otel;
        return otel.WithLogging(b =>
        {
            b.AddProcessor(new PsoLogRedactionProcessor()); // before the exporter's batch processor: nothing unredacted is queued
            b.AddOtlpExporter((o, p) =>
            {
                o.Endpoint = new Uri(t.Endpoint!.ToString().TrimEnd('/') + "/v1/logs");
                o.Protocol = OtlpExportProtocol.HttpProtobuf; // http/json is accepted in the configuration and exported as protobuf by this SDK
                o.TimeoutMilliseconds = 5000;
                if (t.Headers.Count > 0) o.Headers = string.Join(",", t.Headers.Select(h => $"{h.Key}={h.Value}"));
                p.ExportProcessorType = ExportProcessorType.Batch;
                p.BatchExportProcessorOptions.MaxQueueSize = 2048; // bounded: a slow collector drops records, never blocks a request
                p.BatchExportProcessorOptions.MaxExportBatchSize = 512;
                p.BatchExportProcessorOptions.ScheduledDelayMilliseconds = 1000;
                p.BatchExportProcessorOptions.ExporterTimeoutMilliseconds = 5000;
            });
        }, o =>
        {
            o.IncludeFormattedMessage = true;
            o.IncludeScopes = false; // the printed lines carry no scopes either
            o.ParseStateValues = true;
        });
    }
}

/// <summary>Rewrites a log record before export with the rules of <see cref="PsoJsonFormatter"/>: redacted message and string attributes,
/// the exception as its type and redacted stack (never its bare message), the correlation id of the line.</summary>
public sealed class PsoLogRedactionProcessor : BaseProcessor<LogRecord>
{
    public override void OnEnd(LogRecord data)
    {
        if (data.FormattedMessage is not null) data.FormattedMessage = Redaction.Apply(data.FormattedMessage);
        if (data.Body is not null) data.Body = Redaction.Apply(data.Body);
        var attributes = new List<KeyValuePair<string, object?>>();
        if (data.Attributes is { } state)
            foreach (var (k, v) in state)
            {
                if (k == "{OriginalFormat}") continue; // the template: the body is the formatted (redacted) message
                attributes.Add(new(k.Length > 0 ? char.ToLowerInvariant(k[0]) + k[1..] : k, ValueOf(v)));
            }
        if (Correlation.Current is string cid) attributes.Add(new("correlationId", cid));
        if (data.Exception is { } ex)
        {
            attributes.Add(new("exception.type", ex.GetType().Name));
            attributes.Add(new("exception.stacktrace", Redaction.Apply(ex.ToString())));
            data.Exception = null; // the exporter would otherwise send exception.message unredacted
        }
        data.Attributes = attributes;
    }

    private static object? ValueOf(object? v) => v switch
    {
        null => null,
        string s => Redaction.Apply(s),
        bool or byte or sbyte or short or ushort or int or uint or long or ulong or float or double or decimal => v,
        _ => Redaction.Apply(Convert.ToString(v, CultureInfo.InvariantCulture)),
    };
}
