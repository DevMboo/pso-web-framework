using System.Net;
using System.Net.Http.Json;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Pso.Observability;

namespace Pso.Http;

/// <summary>A failed call to another service; <see cref="Kind"/> is a PSO problem kind, so letting it propagate answers the right problem.</summary>
public sealed class PsoUpstreamException(string kind, string service, int? status = null, Exception? inner = null) : Exception($"{kind} ({service})", inner)
{
    public string Kind { get; } = kind;
    public string Service { get; } = service;
    public int? UpstreamStatus { get; } = status;
    /// <summary>True when the call failed fast because the circuit of the upstream is open (Kind is "upstream_unavailable"; nothing was sent).</summary>
    public bool CircuitOpen { get; init; }
    /// <summary>With <see cref="CircuitOpen"/>: seconds until the circuit half-opens (rounded up, at least 1); the PSO problem answer carries it as Retry-After.</summary>
    public int? RetryAfterSeconds { get; init; }
}

/// <summary>
/// Calls to the other services of the workspace by name (PSO_UPSTREAM_&lt;NAME&gt;): TLS verified against the workspace authority, mutual TLS
/// with the service's certificate when configured, the correlation id and trace context propagated, bounded time and size. The caller's
/// token is forwarded only when given.
/// <para>
/// Retries (PSO_UPSTREAM_&lt;NAME&gt;_RETRY_MAX_ATTEMPTS, default 2 attempts in total; _RETRY_BACKOFF_MS 100; _RETRY_MAX_BACKOFF_MS 2000):
/// GET, HEAD, OPTIONS, PUT and DELETE are retried on a connection failure, a timeout before an answer, or a 502/503/504 answer, with an
/// exponential backoff with full jitter; a Retry-After on that answer replaces the computed delay. POST and PATCH are retried only when
/// PSO_UPSTREAM_&lt;NAME&gt;_RETRY_NON_IDEMPOTENT=true AND the request carries an Idempotency-Key header: a behaviour change from 0.3.0,
/// where a POST with an Idempotency-Key was retried without any flag. A body that cannot be re-sent (a stream) is never retried. All
/// attempts and waits share one deadline of max-attempts x the client's per-attempt timeout (5 s); a retry whose wait would end after it is
/// not started. The answer after the last attempt is the last failure, mapped as before.
/// </para>
/// <para>
/// Circuit breaker (opt-in: PSO_UPSTREAM_&lt;NAME&gt;_CIRCUIT_BREAKER=true; _CIRCUIT_FAILURE_THRESHOLD 5, _CIRCUIT_OPEN_MS 30000,
/// _CIRCUIT_HALF_OPEN_PROBES 1): while open, calls fail at once without network I/O with a <see cref="PsoUpstreamException"/> of kind
/// "upstream_unavailable" and <see cref="PsoUpstreamException.CircuitOpen"/> true. State: <see cref="PsoUpstreamCircuits"/>.
/// </para>
/// </summary>
public interface IPsoServiceClient
{
    Task<T?> GetAsync<T>(string service, string path, CancellationToken ct = default);
    Task<T?> PostAsync<T>(string service, string path, object? body, CancellationToken ct = default);
    Task<HttpResponseMessage> SendAsync(string service, HttpRequestMessage request, string? bearer = null, CancellationToken ct = default);
}

internal sealed class PsoServiceClient(IHttpClientFactory factory, IOptions<PsoSettings> settings, PsoServiceTokens? tokens = null, PsoUpstreamCircuits? circuits = null,
    ILogger<PsoServiceClient>? log = null) : IPsoServiceClient
{
    internal const string Prefix = "pso-upstream:";
    private const long MaxResponseBytes = 2 * 1024 * 1024;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public async Task<T?> GetAsync<T>(string service, string path, CancellationToken ct = default)
    {
        using var res = await SendAsync(service, new HttpRequestMessage(HttpMethod.Get, path), null, ct);
        return await res.Content.ReadFromJsonAsync<T>(Json, ct);
    }

    public async Task<T?> PostAsync<T>(string service, string path, object? body, CancellationToken ct = default)
    {
        using var res = await SendAsync(service, new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body, options: Json) }, null, ct);
        return res.Content.Headers.ContentLength == 0 ? default : await res.Content.ReadFromJsonAsync<T>(Json, ct);
    }

    public async Task<HttpResponseMessage> SendAsync(string service, HttpRequestMessage request, string? bearer = null, CancellationToken ct = default)
    {
        if (!settings.Value.Upstreams.TryGetValue(service, out var up)) throw new PsoUpstreamException("unknown_service", service);
        var rel = request.RequestUri?.OriginalString ?? "/";
        if (!rel.StartsWith('/') || rel.Contains("://", StringComparison.Ordinal)) throw new PsoUpstreamException("upstream_policy", service);
        // service credentials (PSO_UPSTREAM_<NAME>_AUTH): the service token replaces the caller's; refused or unavailable before anything is sent
        if (up.Auth is not null) bearer = await (tokens ?? throw new PsoUpstreamException("upstream_unavailable", service)).AuthorizeAsync(up, bearer, ct);
        request.RequestUri = new Uri(up.BaseAddress, rel.TrimStart('/'));
        if (Correlation.Current is string cid) request.Headers.TryAddWithoutValidation("X-Correlation-ID", cid);
        // with an Activity, HttpClient's instrumentation injects the traceparent of the CLIENT span itself; without one, the request's own trace is passed on
        if (System.Diagnostics.Activity.Current is null && Correlation.CurrentTraceparent is string tp) request.Headers.TryAddWithoutValidation("traceparent", tp);
        if (bearer is not null) request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", bearer);
        var r = up.Resilience;
        var retriable = Retriable(request, r);
        var breaker = circuits?.For(up);
        var client = factory.CreateClient(Prefix + service);
        // one deadline for all attempts and waits: max-attempts x the per-attempt total timeout of the client (5 s)
        var deadline = client.Timeout == Timeout.InfiniteTimeSpan ? DateTimeOffset.MaxValue : DateTimeOffset.UtcNow + client.Timeout * r.MaxAttempts;
        PsoUpstreamException? last = null;
        for (var attempt = 1; ; attempt++)
        {
            var ticket = default(PsoCircuitBreaker.Ticket);
            if (breaker is not null && !breaker.TryAcquire(out ticket, out var retryIn))
            {
                if (last is not null) throw last; // the retry loop stops when the circuit opens
                throw new PsoUpstreamException("upstream_unavailable", service) { CircuitOpen = true, RetryAfterSeconds = Math.Max(1, (int)Math.Ceiling(retryIn.TotalSeconds)) };
            }
            var recorded = breaker is null;
            var answered = false;
            TimeSpan? retryAfter = null;
            var transient = false;
            try
            {
                var res = await client.SendAsync(attempt == 1 ? request : Clone(request), HttpCompletionOption.ResponseHeadersRead, ct);
                var status = (int)res.StatusCode;
                answered = true;
                if (!recorded) { if (status >= 500) breaker!.Failure(ticket); else breaker!.Success(ticket); recorded = true; }
                if (res.Content.Headers.ContentLength > MaxResponseBytes) { res.Dispose(); throw new PsoUpstreamException("upstream_response_too_large", service); }
                await res.Content.LoadIntoBufferAsync(MaxResponseBytes, ct);
                if (status < 400) return res;
                transient = status is 502 or 503 or 504;
                retryAfter = transient ? RetryAfter(res) : null;
                res.Dispose();
                last = new PsoUpstreamException(status switch { 404 => "upstream_not_found", 409 => "upstream_conflict", 503 => "upstream_unavailable", 504 => "upstream_timeout", < 500 => "upstream_rejected", _ => "bad_gateway" }, service, status);
            }
            catch (HttpRequestException ex) when (ex.InnerException is AuthenticationException) { if (!recorded) { breaker!.Failure(ticket); recorded = true; } throw new PsoUpstreamException("upstream_tls", service, null, ex); }
            catch (HttpRequestException ex) when (ex.StatusCode is null && ex.Message.Contains("buffer", StringComparison.OrdinalIgnoreCase)) { throw new PsoUpstreamException("upstream_response_too_large", service, null, ex); }
            catch (HttpRequestException ex) { if (!recorded) { breaker!.Failure(ticket); recorded = true; } transient = !answered; last = new PsoUpstreamException("upstream_unavailable", service, null, ex); }
            catch (TaskCanceledException ex) when (!ct.IsCancellationRequested) { if (!recorded) { breaker!.Failure(ticket); recorded = true; } transient = !answered; last = new PsoUpstreamException("upstream_timeout", service, null, ex); }
            finally { if (!recorded) breaker!.Release(ticket); } // cancelled by the caller, or nothing to record
            var failure = last!;
            if (!transient || !retriable || attempt >= r.MaxAttempts) throw failure;
            var wait = retryAfter ?? r.Backoff(attempt);
            if (DateTimeOffset.UtcNow + wait > deadline) throw failure; // the wait would end after the deadline: the last failure is the answer
            log?.LogDebug("retrying upstream call {Service} attempt {Attempt} after {DelayMs} ms ({Kind})", service, attempt + 1, (long)wait.TotalMilliseconds, failure.Kind);
            circuits?.CountRetry(service);
            await Task.Delay(wait, ct);
        }
    }

    /// <summary>GET, HEAD, OPTIONS, PUT and DELETE; POST and PATCH only with RETRY_NON_IDEMPOTENT=true AND an Idempotency-Key; never a body that cannot be re-sent.</summary>
    private static bool Retriable(HttpRequestMessage request, UpstreamResilience r)
    {
        if (r.MaxAttempts <= 1) return false;
        var m = request.Method;
        var idempotent = m == HttpMethod.Get || m == HttpMethod.Head || m == HttpMethod.Options || m == HttpMethod.Put || m == HttpMethod.Delete
            || ((m == HttpMethod.Post || m == HttpMethod.Patch) && r.RetryNonIdempotent && request.Headers.Contains("Idempotency-Key"));
        return idempotent && request.Content is null or ByteArrayContent or ReadOnlyMemoryContent or JsonContent;
    }

    /// <summary>Retry-After of a 502/503/504 (delta-seconds or an HTTP-date); null when absent or unparseable.</summary>
    private static TimeSpan? RetryAfter(HttpResponseMessage res)
    {
        var h = res.Headers.RetryAfter;
        if (h?.Delta is TimeSpan d) return d < TimeSpan.Zero ? TimeSpan.Zero : d;
        if (h?.Date is DateTimeOffset at) { var w = at - DateTimeOffset.UtcNow; return w < TimeSpan.Zero ? TimeSpan.Zero : w; }
        return null;
    }

    private static HttpRequestMessage Clone(HttpRequestMessage r)
    {
        var c = new HttpRequestMessage(r.Method, r.RequestUri) { Content = r.Content, Version = r.Version };
        foreach (var h in r.Headers) c.Headers.TryAddWithoutValidation(h.Key, h.Value);
        return c;
    }

    /// <summary>One named HttpClient per declared upstream, with its own TLS material (IHttpClientFactory manages handler lifetimes).</summary>
    internal static void Register(IServiceCollection services, PsoSettings s)
    {
        services.AddHttpClient(); // the factory exists even when no upstream is declared (the client is always injectable)
        foreach (var up in s.Upstreams.Values)
        {
            services.AddHttpClient(Prefix + up.Name, c => { c.Timeout = TimeSpan.FromSeconds(5); c.MaxResponseContentBufferSize = MaxResponseBytes; })
                .ConfigurePrimaryHttpMessageHandler(() => Handler(up));
        }
        services.AddSingleton(sp => new PsoUpstreamCircuits(sp.GetService<ILoggerFactory>(), sp.GetService<PsoMetrics>()));
        services.AddSingleton<IPsoServiceClient, PsoServiceClient>();
    }

    private static SocketsHttpHandler Handler(Upstream up)
    {
        var h = new SocketsHttpHandler { AllowAutoRedirect = false, ConnectTimeout = TimeSpan.FromSeconds(2), UseProxy = false, AutomaticDecompression = DecompressionMethods.None };
        if (!up.Tls) return h;
        X509Certificate2Collection? anchors = null;
        if (up.CaFile is not null) { anchors = []; anchors.ImportFromPemFile(up.CaFile); }
        var ssl = new SslClientAuthenticationOptions { TargetHost = up.Host, EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13 };
        if (up.CertFile is not null && up.KeyFile is not null) ssl.ClientCertificates = [X509Certificate2.CreateFromPemFile(up.CertFile, up.KeyFile)];
        if (anchors is not null)
        {
            ssl.RemoteCertificateValidationCallback = (_, cert, _, errors) =>
            {
                if (cert is null || (errors & SslPolicyErrors.RemoteCertificateNameMismatch) != 0) return false;
                using var chain = new X509Chain();
                chain.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
                chain.ChainPolicy.CustomTrustStore.AddRange(anchors);
                chain.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
                return chain.Build(new X509Certificate2(cert));
            };
        }
        h.SslOptions = ssl;
        return h;
    }
}
