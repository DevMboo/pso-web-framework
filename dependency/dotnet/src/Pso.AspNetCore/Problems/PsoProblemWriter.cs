using System.Text.Json;
using Microsoft.AspNetCore.Diagnostics;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.Extensions.Logging;
using Pso.Observability;

namespace Pso.Problems;

/// <summary>Writes PSO problems; the correlation id is the one of the current request.</summary>
public static class PsoProblemWriter
{
    public static async Task WriteAsync(HttpContext http, string kind, string? detail = null, IEnumerable<FieldProblem>? errors = null, int statusIfUnknown = 500)
    {
        if (http.Response.HasStarted) return;
        var body = ProblemCatalog.Body(kind, Correlation.Of(http), http.Request.Path.Value, errors, detail, statusIfUnknown);
        http.Response.StatusCode = (int)body["status"]!;
        http.Response.ContentType = ProblemCatalog.ContentType;
        await http.Response.Body.WriteAsync(ProblemCatalog.Serialize(body));
    }

    /// <summary>The answer of <c>[ApiController]</c> to an invalid model: validation_failed with field paths and messages (never the values).</summary>
    public static IActionResult InvalidModel(ActionContext ctx)
    {
        var errors = new List<FieldProblem>();
        var invalidJson = false;
        foreach (var (key, entry) in ctx.ModelState)
        {
            if (entry.ValidationState != ModelValidationState.Invalid) continue;
            foreach (var e in entry.Errors)
            {
                // System.Text.Json reports a malformed document with its position (LineNumber / BytePositionInLine); a value of the wrong type
                // ("could not be converted") is a field problem of an otherwise well-formed body
                var message = e.Exception?.Message ?? e.ErrorMessage;
                if (e.Exception is JsonException || (key.StartsWith('$') && message.Contains("LineNumber", StringComparison.Ordinal) && !message.Contains("could not be converted", StringComparison.Ordinal))) invalidJson = true;
                var field = key.StartsWith("$.", StringComparison.Ordinal) ? key[2..] : key.Length == 0 || key == "$" ? null : key;
                errors.Add(new FieldProblem(e.ErrorMessage.Length > 0 ? e.ErrorMessage : "invalid value", field is null ? null : JsonNamingPolicy.CamelCase.ConvertName(field.Split('.')[0]) + (field.Contains('.') ? field[field.IndexOf('.')..] : "")));
            }
        }
        var kind = invalidJson ? "invalid_json" : "validation_failed";
        var body = ProblemCatalog.Body(kind, Correlation.Of(ctx.HttpContext), ctx.HttpContext.Request.Path.Value, invalidJson ? null : errors.Take(50));
        return new ContentResult { StatusCode = (int)body["status"]!, ContentType = ProblemCatalog.ContentType, Content = Json.Canonical.Serialize(body) };
    }
}

/// <summary>Every unhandled exception becomes a PSO problem; the cause is logged (redacted), the caller sees only the generic problem.</summary>
public sealed class PsoExceptionHandler(ILogger<PsoExceptionHandler> log) : IExceptionHandler
{
    public async ValueTask<bool> TryHandleAsync(HttpContext http, Exception ex, CancellationToken ct)
    {
        switch (ex)
        {
            case PsoProblemException p:
                await PsoProblemWriter.WriteAsync(http, p.Kind, p.Detail, p.Errors);
                return true;
            case Http.PsoUpstreamException u:
                log.LogWarning("upstream call failed: {Service} {Kind} {Status}", u.Service, u.Kind, u.UpstreamStatus);
                if (u.CircuitOpen && u.RetryAfterSeconds is int wait && !http.Response.HasStarted) http.Response.Headers.RetryAfter = wait.ToString(System.Globalization.CultureInfo.InvariantCulture);
                await PsoProblemWriter.WriteAsync(http, u.Kind);
                return true;
            case BadHttpRequestException b:
                await PsoProblemWriter.WriteAsync(http, b.StatusCode == 413 ? "payload_too_large" : ProblemCatalog.KindForStatus(b.StatusCode), statusIfUnknown: b.StatusCode);
                return true;
            case OperationCanceledException when http.RequestAborted.IsCancellationRequested:
                return true; // the client went away: nothing to answer
            default:
                log.LogError(ex, "unhandled error");
                await PsoProblemWriter.WriteAsync(http, "internal_error");
                return true;
        }
    }
}
