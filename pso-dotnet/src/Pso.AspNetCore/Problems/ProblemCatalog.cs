using System.Text;
using System.Text.Json.Nodes;
using Pso.Json;

namespace Pso.Problems;

/// <summary>One kind of the PSO error standard (the problem catalog shared by every runtime; the conformance tests compare them).</summary>
public sealed record ProblemKind(string Legacy, int Status, string Code, string Slug, string Title, string Detail);

/// <summary>A field-level validation problem: the field path and a message, never the rejected value.</summary>
public sealed record FieldProblem(string Message, string? Field = null);

/// <summary>
/// RFC 9457 Problem Details in the PSO format: members type, title, status, detail, instance, code, correlationId, errors, error
/// (deprecated legacy code), in this order, as <c>application/problem+json</c>.
/// </summary>
public static class ProblemCatalog
{
    public const string ContentType = "application/problem+json";

    public static readonly IReadOnlyList<ProblemKind> Kinds =
    [
        new("bad_request", 400, "PSO_HTTP_BAD_REQUEST", "http-bad-request", "Bad request", "The request could not be understood."),
        new("validation_failed", 400, "PSO_VALIDATION_FAILED", "validation-failed", "Validation failed", "The request is not valid; see the errors member."),
        new("invalid_json", 400, "PSO_HTTP_INVALID_JSON", "http-invalid-json", "Malformed JSON body", "The request body is not valid JSON."),
        new("malformed_multipart", 400, "PSO_HTTP_MALFORMED_MULTIPART", "http-malformed-multipart", "Malformed multipart body", "The multipart/form-data body is malformed."),
        new("request_aborted", 400, "PSO_HTTP_REQUEST_ABORTED", "http-request-aborted", "Request aborted", "The client closed the request before it was complete."),
        new("unauthorized", 401, "PSO_AUTH_UNAUTHORIZED", "auth-unauthorized", "Authentication required", "Valid credentials are required to access this resource."),
        new("forbidden", 403, "PSO_AUTH_FORBIDDEN", "auth-forbidden", "Access denied", "The authenticated caller is not allowed to perform this operation."),
        new("not_found", 404, "PSO_HTTP_NOT_FOUND", "http-not-found", "Resource not found", "No resource matches the request."),
        new("conflict", 409, "PSO_HTTP_CONFLICT", "http-conflict", "Conflict", "The request conflicts with the current state of the resource."),
        new("upstream_not_found", 404, "PSO_UPSTREAM_NOT_FOUND", "upstream-not-found", "Resource not found", "A resource this request depends on does not exist in an upstream service."),
        new("upstream_conflict", 409, "PSO_UPSTREAM_CONFLICT", "upstream-conflict", "Conflict", "An upstream service refused the operation because it conflicts with the current state of a resource."),
        new("payload_too_large", 413, "PSO_HTTP_PAYLOAD_TOO_LARGE", "http-payload-too-large", "Request body too large", "The request body exceeds the configured limit."),
        new("file_too_large", 413, "PSO_FILE_TOO_LARGE", "file-too-large", "File too large", "An uploaded file exceeds the allowed size."),
        new("method_not_allowed", 405, "PSO_HTTP_METHOD_NOT_ALLOWED", "http-method-not-allowed", "Method not allowed", "The HTTP method is not supported for this resource."),
        new("multipart_not_enabled", 415, "PSO_HTTP_MULTIPART_DISABLED", "http-multipart-disabled", "Multipart not enabled", "Multipart requests are not enabled for this service."),
        new("unsupported_media_type", 415, "PSO_HTTP_UNSUPPORTED_MEDIA_TYPE", "http-unsupported-media-type", "Unsupported media type", "The request content type is not supported; use application/json."),
        new("header_fields_too_large", 431, "PSO_HTTP_HEADERS_TOO_LARGE", "http-headers-too-large", "Request headers too large", "The request headers exceed the configured limit."),
        new("too_many_requests", 429, "PSO_RATE_LIMITED", "rate-limited", "Too many requests", "The rate limit was exceeded; retry after the interval given in Retry-After."),
        new("internal_error", 500, "PSO_INTERNAL_ERROR", "internal-error", "Internal error", "The server could not complete the request."),
        new("upstream_policy", 500, "PSO_UPSTREAM_POLICY", "upstream-policy", "Upstream call refused by policy", "The outbound call was refused by the destination policy; nothing was sent."),
        new("bad_gateway", 502, "PSO_UPSTREAM_BAD_GATEWAY", "upstream-bad-gateway", "Bad gateway", "An upstream service returned an invalid response."),
        new("upstream_rejected", 502, "PSO_UPSTREAM_REJECTED", "upstream-rejected", "Upstream rejected the request", "An upstream service refused a request this service made to complete the operation."),
        new("upstream_tls", 502, "PSO_UPSTREAM_TLS", "upstream-tls", "Upstream TLS failure", "The TLS connection to an upstream service could not be established or verified."),
        new("upstream_response_too_large", 502, "PSO_UPSTREAM_RESPONSE_TOO_LARGE", "upstream-response-too-large", "Upstream response too large", "An upstream service returned a response larger than the configured limit."),
        new("unknown_service", 502, "PSO_UPSTREAM_UNKNOWN_SERVICE", "upstream-unknown-service", "Upstream not configured", "The route refers to an upstream service that is not configured."),
        new("upstream_unavailable", 503, "PSO_UPSTREAM_UNAVAILABLE", "upstream-unavailable", "Upstream unavailable", "An upstream service could not be reached."),
        new("storage_unavailable", 503, "PSO_STORAGE_UNAVAILABLE", "storage-unavailable", "Storage unavailable", "The file storage backend could not complete the operation."),
        new("server_busy", 503, "PSO_SERVER_BUSY", "server-busy", "Server busy", "The server is at its concurrency limit; retry shortly."),
        new("rate_limit_unavailable", 503, "PSO_RATE_LIMIT_UNAVAILABLE", "rate-limit-unavailable", "Rate limiting unavailable", "The shared rate limit backend is unavailable and the policy is to refuse requests."),
        new("upstream_timeout", 504, "PSO_UPSTREAM_TIMEOUT", "upstream-timeout", "Upstream timeout", "An upstream service did not answer in time."),
    ];

    private static readonly Dictionary<string, ProblemKind> ByLegacy = Kinds.ToDictionary(k => k.Legacy);
    private static readonly Dictionary<int, ProblemKind> ByStatus = Kinds.GroupBy(k => k.Status).ToDictionary(g => g.Key, g => g.First());

    public static ProblemKind? Find(string legacy) => ByLegacy.GetValueOrDefault(legacy);

    /// <summary>The kind a plain framework status maps to (404 -> not_found, 405 -> method_not_allowed, ...).</summary>
    public static string KindForStatus(int status) => ByStatus.TryGetValue(status, out var k) ? k.Legacy : status >= 500 ? "internal_error" : "bad_request";

    /// <summary>The request path without its query string, as a safe URI reference (at most 512 characters).</summary>
    public static string? InstanceOf(string? path)
    {
        if (string.IsNullOrEmpty(path)) return null;
        var p = path.Split('?', 2)[0];
        if (p.Length > 512) p = p[..512];
        var sb = new StringBuilder();
        foreach (var b in Encoding.UTF8.GetBytes(p))
        {
            var c = (char)b;
            if (b < 0x80 && (char.IsAsciiLetterOrDigit(c) || "-._~/:@!$&'()*+,;=%".Contains(c))) sb.Append(c);
            else sb.Append('%').Append(b.ToString("X2", System.Globalization.CultureInfo.InvariantCulture));
        }
        return sb.ToString();
    }

    public static JsonObject Body(string kind, string correlationId, string? instance = null, IEnumerable<FieldProblem>? errors = null, string? detail = null, int statusIfUnknown = 500)
    {
        var k = Find(kind);
        var b = new JsonObject();
        if (k is not null) { b["type"] = $"urn:pso:problem:{k.Slug}"; b["title"] = k.Title; b["status"] = k.Status; b["detail"] = detail ?? k.Detail; }
        else { b["type"] = $"urn:pso:problem:http-{statusIfUnknown}"; b["title"] = $"HTTP {statusIfUnknown}"; b["status"] = statusIfUnknown; b["detail"] = detail ?? kind; }
        if (InstanceOf(instance) is string inst) b["instance"] = inst;
        b["code"] = k?.Code ?? $"PSO_HTTP_ERROR_{statusIfUnknown}";
        b["correlationId"] = correlationId;
        var errs = errors?.ToList() ?? [];
        if (errs.Count > 0)
        {
            var arr = new JsonArray();
            foreach (var e in errs)
            {
                var o = new JsonObject();
                if (e.Field is not null) o["field"] = e.Field;
                o["message"] = e.Message;
                arr.Add(o);
            }
            b["errors"] = arr;
        }
        b["error"] = k?.Legacy ?? kind;
        return b;
    }

    public static int StatusOf(string kind, int statusIfUnknown = 500) => Find(kind)?.Status ?? statusIfUnknown;

    public static byte[] Serialize(JsonObject body) => Encoding.UTF8.GetBytes(Canonical.Serialize(body));
}

/// <summary>Throw it anywhere: the PSO exception handler answers with the problem of <see cref="Kind"/>. The detail is shown to the caller.</summary>
public class PsoProblemException(string kind, string? detail = null, IReadOnlyList<FieldProblem>? errors = null) : Exception(detail ?? kind)
{
    public string Kind { get; } = kind;
    public string? Detail { get; } = detail;
    public IReadOnlyList<FieldProblem> Errors { get; } = errors ?? [];
    public int Status => ProblemCatalog.StatusOf(Kind);

    public static PsoProblemException NotFound(string detail) => new("not_found", detail);
    public static PsoProblemException Conflict(string detail) => new("conflict", detail);
}
