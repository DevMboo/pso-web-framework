using System.Net;
using System.Net.Http.Json;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Pso.Observability;

namespace Pso.Http;

/// <summary>A failed call to another service; <see cref="Kind"/> is a PSO problem kind, so letting it propagate answers the right problem.</summary>
public sealed class PsoUpstreamException(string kind, string service, int? status = null, Exception? inner = null) : Exception($"{kind} ({service})", inner)
{
    public string Kind { get; } = kind;
    public string Service { get; } = service;
    public int? UpstreamStatus { get; } = status;
}

/// <summary>
/// Calls to the other services of the workspace by name (PSO_UPSTREAM_&lt;NAME&gt;): TLS verified against the workspace authority, mutual TLS
/// with the service's certificate when configured, the correlation id and trace context propagated, bounded time and size, idempotent
/// requests (and POSTs carrying an Idempotency-Key) retried once on a connection failure. The caller's token is forwarded only when given.
/// </summary>
public interface IPsoServiceClient
{
    Task<T?> GetAsync<T>(string service, string path, CancellationToken ct = default);
    Task<T?> PostAsync<T>(string service, string path, object? body, CancellationToken ct = default);
    Task<HttpResponseMessage> SendAsync(string service, HttpRequestMessage request, string? bearer = null, CancellationToken ct = default);
}

internal sealed class PsoServiceClient(IHttpClientFactory factory, IOptions<PsoSettings> settings) : IPsoServiceClient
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
        request.RequestUri = new Uri(up.BaseAddress, rel.TrimStart('/'));
        if (Correlation.Current is string cid) request.Headers.TryAddWithoutValidation("X-Correlation-ID", cid);
        // with an Activity, HttpClient's instrumentation injects the traceparent of the CLIENT span itself; without one, the request's own trace is passed on
        if (System.Diagnostics.Activity.Current is null && Correlation.CurrentTraceparent is string tp) request.Headers.TryAddWithoutValidation("traceparent", tp);
        if (bearer is not null) request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", bearer);
        var retriable = request.Method == HttpMethod.Get || request.Method == HttpMethod.Head || request.Method == HttpMethod.Put || request.Method == HttpMethod.Delete || request.Headers.Contains("Idempotency-Key");
        var client = factory.CreateClient(Prefix + service);
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                var res = await client.SendAsync(attempt == 1 ? request : Clone(request), HttpCompletionOption.ResponseHeadersRead, ct);
                if (res.Content.Headers.ContentLength > MaxResponseBytes) { res.Dispose(); throw new PsoUpstreamException("upstream_response_too_large", service); }
                await res.Content.LoadIntoBufferAsync(MaxResponseBytes, ct);
                if ((int)res.StatusCode >= 400)
                {
                    var status = (int)res.StatusCode;
                    res.Dispose();
                    throw new PsoUpstreamException(status switch { 404 => "upstream_not_found", 409 => "upstream_conflict", 503 => "upstream_unavailable", 504 => "upstream_timeout", < 500 => "upstream_rejected", _ => "bad_gateway" }, service, status);
                }
                return res;
            }
            catch (HttpRequestException ex) when (ex.InnerException is AuthenticationException) { throw new PsoUpstreamException("upstream_tls", service, null, ex); }
            catch (HttpRequestException ex) when (ex.StatusCode is null && ex.Message.Contains("buffer", StringComparison.OrdinalIgnoreCase)) { throw new PsoUpstreamException("upstream_response_too_large", service, null, ex); }
            catch (HttpRequestException ex) { if (!retriable || attempt >= 2) throw new PsoUpstreamException("upstream_unavailable", service, null, ex); }
            catch (TaskCanceledException ex) when (!ct.IsCancellationRequested) { if (!retriable || attempt >= 2) throw new PsoUpstreamException("upstream_timeout", service, null, ex); }
            await Task.Delay(100, ct);
        }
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
