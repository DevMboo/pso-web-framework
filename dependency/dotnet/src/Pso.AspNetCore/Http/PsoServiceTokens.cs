using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Pso.Security;

namespace Pso.Http;

/// <summary>How a service authenticates its outbound calls to one upstream (PSO_UPSTREAM_&lt;NAME&gt;_AUTH).</summary>
public enum ServiceAuthMode { ClientCredentials, TokenExchange }

/// <summary>The service-credential policy of one upstream: the grant, and the optional scope, audience and resource (RFC 8707) parameters.</summary>
public sealed record UpstreamAuth(ServiceAuthMode Mode, string? Scope, string? Audience, string? Resource);

/// <summary>
/// The service's own OAuth 2.0 client at the identity provider (PSO_OAUTH_*), used for the client credentials grant (RFC 6749 §4.4) and
/// token exchange (RFC 8693). The client secret comes from the environment or a secret file only and is never printed.
/// </summary>
public sealed record ServiceCredentialSettings(Uri TokenUri, string ClientId, string ClientSecret, bool ClientSecretBasic, int TimeoutMs, int RefreshSkewSeconds,
    int CacheMaxEntries, string? CaFile, string[] PrivateHosts)
{
    public override string ToString() =>
        $"ServiceCredentialSettings {{ TokenEndpoint = {TokenUri.Host}{TokenUri.AbsolutePath}, ClientId = {ClientId}, ClientSecret = (set), AuthMethod = {(ClientSecretBasic ? "client_secret_basic" : "client_secret_post")}, TimeoutMs = {TimeoutMs}, RefreshSkewSeconds = {RefreshSkewSeconds}, CacheMaxEntries = {CacheMaxEntries} }}";

    private static readonly Regex Digits = new("^[0-9]{1,9}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex NqChar = new("^[\\x21\\x23-\\x5B\\x5D-\\x7E]+\\z", RegexOptions.CultureInvariant);
    private static readonly Regex Scheme = new("^[A-Za-z][A-Za-z0-9+.-]*:", RegexOptions.CultureInvariant);
    private static readonly Regex PolicyVariable = new("^PSO_UPSTREAM_([A-Z0-9_]+?)_(AUTH|AUTH_SCOPE|AUTH_AUDIENCE|AUTH_RESOURCE)\\z", RegexOptions.CultureInvariant);

    /// <summary>The per-upstream policy suffixes: these variables never declare an upstream.</summary>
    internal static readonly string[] UpstreamSuffixes = ["_AUTH", "_AUTH_SCOPE", "_AUTH_AUDIENCE", "_AUTH_RESOURCE"];

    /// <summary>
    /// Reads the per-upstream _AUTH policies (setting <see cref="Upstream.Auth"/>) and, when an upstream uses service credentials or
    /// PSO_OAUTH_TOKEN_URI is set, the global client. Every problem names the variable and never a secret value.
    /// </summary>
    internal static ServiceCredentialSettings? Load(Func<string, string> get, IEnumerable<string> keys, Dictionary<string, Upstream> upstreams, bool production, Regex hostPort, List<string> p)
    {
        // policy variables of an upstream that is not declared (an upstream name cannot end with a policy suffix)
        foreach (var k in keys.Where(k => get(k).Length > 0).Order(StringComparer.Ordinal))
        {
            var m = PolicyVariable.Match(k);
            if (m.Success && !upstreams.ContainsKey(m.Groups[1].Value.ToLowerInvariant().Replace('_', '-')))
                p.Add($"{k}: there is no upstream PSO_UPSTREAM_{m.Groups[1].Value} (the suffixes _AUTH, _AUTH_SCOPE, _AUTH_AUDIENCE and _AUTH_RESOURCE are policy variables; an upstream name cannot end with them)");
        }

        var tokenUriRaw = get("PSO_OAUTH_TOKEN_URI").Trim();
        var anyAuth = false;
        foreach (var name in upstreams.Keys.Order(StringComparer.Ordinal).ToList())
        {
            var up = upstreams[name];
            var v = $"PSO_UPSTREAM_{name.ToUpperInvariant().Replace('-', '_')}";
            var modeRaw = get($"{v}_AUTH").Trim();
            ServiceAuthMode? mode = modeRaw switch { "" or "none" => null, "client-credentials" => ServiceAuthMode.ClientCredentials, "token-exchange" => ServiceAuthMode.TokenExchange, _ => null };
            if (modeRaw is not ("" or "none" or "client-credentials" or "token-exchange")) { p.Add($"{v}_AUTH must be none, client-credentials or token-exchange"); continue; }
            var scope = get($"{v}_AUTH_SCOPE").Trim();
            var audience = get($"{v}_AUTH_AUDIENCE");
            var resource = get($"{v}_AUTH_RESOURCE").Trim();
            if (mode is null)
            {
                foreach (var (suffix, value) in new[] { ("_AUTH_SCOPE", scope), ("_AUTH_AUDIENCE", audience), ("_AUTH_RESOURCE", resource) })
                    if (value.Length > 0) p.Add($"{v}{suffix} has no effect without {v}_AUTH");
                continue;
            }
            anyAuth = true;
            var scopes = scope.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (scopes.Any(s => !NqChar.IsMatch(s))) p.Add($"{v}_AUTH_SCOPE: a scope may only hold the characters ! # through [ and ] through ~ (RFC 6749), separated by spaces");
            if (audience.Length > 256 || audience.Any(char.IsControl)) p.Add($"{v}_AUTH_AUDIENCE must have 1 to 256 characters and no control characters");
            if (resource.Length > 0 && (!Scheme.IsMatch(resource) || resource.Contains('#') || !Uri.TryCreate(resource, UriKind.Absolute, out _)))
                p.Add($"{v}_AUTH_RESOURCE must be an absolute URI without a fragment (RFC 8707)");
            if (tokenUriRaw.Length == 0) p.Add($"{v} uses service credentials but PSO_OAUTH_TOKEN_URI is not configured");
            if (!up.Tls && !IsLoopback(up.Host)) p.Add($"{v}_AUTH: the upstream is reached in plain http on a non-loopback host; a service token never travels in clear text between hosts (enable {v}_TLS)");
            upstreams[name] = up with { Auth = new UpstreamAuth(mode.Value, scopes.Length > 0 ? string.Join(' ', scopes) : null, audience.Length > 0 ? audience : null, resource.Length > 0 ? resource : null) };
        }
        if (!anyAuth && tokenUriRaw.Length == 0) return null;

        int Number(string name, int d, int min, int max)
        {
            var raw = get(name).Trim();
            if (raw.Length == 0) return d;
            if (!Digits.IsMatch(raw) || !int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var n) || n < min || n > max)
            {
                p.Add($"{name} must be a whole number between {min} and {max}");
                return d;
            }
            return n;
        }

        var privateHosts = get("PSO_OAUTH_PRIVATE_HOSTS").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Select(x => x.ToLowerInvariant()).ToArray();
        foreach (var h in privateHosts) if (!hostPort.IsMatch(h)) p.Add($"PSO_OAUTH_PRIVATE_HOSTS: \"{h}\" is not host:port (the port is required; no wildcards, schemes or paths)");
        Uri? uri = null;
        if (tokenUriRaw.Length > 0)
        {
            uri = TokenUriProblem(tokenUriRaw, production, privateHosts, out var why);
            if (why is not null) p.Add($"PSO_OAUTH_TOKEN_URI: {why}");
        }

        var clientId = get("PSO_OAUTH_CLIENT_ID");
        if (clientId.Length == 0) p.Add("PSO_OAUTH_CLIENT_ID is required for service credentials");
        else if (clientId.Length > 256 || clientId.Any(char.IsControl)) p.Add("PSO_OAUTH_CLIENT_ID must have 1 to 256 characters and no control characters");
        var inline = get("PSO_OAUTH_CLIENT_SECRET");
        var secretFile = get("PSO_OAUTH_CLIENT_SECRET_FILE");
        var secret = "";
        if (inline.Length > 0 && secretFile.Length > 0) p.Add("PSO_OAUTH_CLIENT_SECRET and PSO_OAUTH_CLIENT_SECRET_FILE are exclusive: set only one");
        else if (inline.Length > 0) secret = inline;
        else if (secretFile.Length > 0)
        {
            try
            {
                var info = new FileInfo(secretFile);
                if (Directory.Exists(secretFile)) p.Add($"PSO_OAUTH_CLIENT_SECRET_FILE: {secretFile} is not a regular file");
                else if (!info.Exists) p.Add($"PSO_OAUTH_CLIENT_SECRET_FILE: {secretFile} does not exist");
                else if (info.Length > 4096) p.Add($"PSO_OAUTH_CLIENT_SECRET_FILE: {secretFile} is larger than 4096 bytes");
                else
                {
                    secret = File.ReadAllText(secretFile).Trim();
                    if (secret.Length == 0) p.Add($"PSO_OAUTH_CLIENT_SECRET_FILE: {secretFile} is empty");
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { p.Add($"PSO_OAUTH_CLIENT_SECRET_FILE: {secretFile} cannot be read ({ex.GetType().Name})"); }
        }
        else p.Add("PSO_OAUTH_CLIENT_SECRET or PSO_OAUTH_CLIENT_SECRET_FILE is required for service credentials");

        var method = get("PSO_OAUTH_AUTH_METHOD").Trim();
        if (method.Length > 0 && method is not ("client_secret_basic" or "client_secret_post")) p.Add("PSO_OAUTH_AUTH_METHOD must be client_secret_basic or client_secret_post");
        var timeout = Number("PSO_OAUTH_TIMEOUT_MS", 3000, 100, 30_000);
        var skew = Number("PSO_OAUTH_REFRESH_SKEW_SECONDS", 30, 0, 300);
        var max = Number("PSO_OAUTH_CACHE_MAX_ENTRIES", 1000, 1, 100_000);
        var ca = get("PSO_OAUTH_CA_FILE") is { Length: > 0 } c ? c : null;
        if (ca is not null) CaProblem(ca, p);
        return uri is null ? null : new ServiceCredentialSettings(uri, clientId, secret, method != "client_secret_post", timeout, skew, max, ca, privateHosts);
    }

    internal static bool IsLoopback(string host)
    {
        var h = host.Trim('[', ']');
        return h.Equals("localhost", StringComparison.OrdinalIgnoreCase) || (IPAddress.TryParse(h, out var ip) && IPAddress.IsLoopback(ip));
    }

    /// <summary>https; plain http only for a loopback host outside production; no credentials, no fragment; a literal blocked address needs an approval.</summary>
    internal static Uri? TokenUriProblem(string raw, bool production, string[] privateHosts, out string? why)
    {
        why = null;
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u) || string.IsNullOrEmpty(u.Host) || u.Scheme is not ("http" or "https")) { why = "must be an absolute http(s) URL"; return null; }
        if (!string.IsNullOrEmpty(u.UserInfo)) { why = "credentials in the URL are not allowed (use the client id and the client secret)"; return null; }
        if (raw.Contains('#')) { why = "a fragment is not allowed"; return null; }
        var loopback = IsLoopback(u.Host);
        if (u.Scheme == "http")
        {
            if (loopback && production) { why = "http to loopback is a development-only exception and is disabled in production"; return null; }
            if (!loopback) { why = "the token endpoint must use https"; return null; }
        }
        if (IPAddress.TryParse(u.Host.Trim('[', ']'), out var literal) && JwksAccessPolicy.Blocked(literal) && !JwksAccessPolicy.Approved(u, privateHosts))
        {
            why = "the host is a private, link-local, metadata or otherwise blocked address (approve it with PSO_OAUTH_PRIVATE_HOSTS = host:port, https only)";
            return null;
        }
        return u;
    }

    private static void CaProblem(string ca, List<string> p)
    {
        try
        {
            if (!File.Exists(ca)) { p.Add($"PSO_OAUTH_CA_FILE: {ca} does not exist"); return; }
            var text = File.ReadAllText(ca);
            if (text.Contains("PRIVATE KEY-----", StringComparison.Ordinal)) { p.Add($"PSO_OAUTH_CA_FILE: {ca} holds a private key (it must hold only the authority's certificates)"); return; }
            var anchors = new X509Certificate2Collection();
            anchors.ImportFromPem(text);
            if (anchors.Count == 0) p.Add($"PSO_OAUTH_CA_FILE: {ca} contains no certificate");
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or CryptographicException) { p.Add($"PSO_OAUTH_CA_FILE: {ca} cannot be read as a PEM certificate bundle ({ex.GetType().Name})"); }
    }
}

/// <summary>A failed token request; <see cref="Code"/> is one of the stable failure codes (timeout, network, tls, redirect, status_&lt;n&gt;, ...).</summary>
public sealed class PsoServiceTokenException(string code, string? oauthError = null) : Exception($"service token request failed: {code}")
{
    public string Code { get; } = code;
    /// <summary>The identity provider's RFC 6749 error code, when it sent a well-formed one (error_description is never kept).</summary>
    public string? OAuthError { get; } = oauthError;
}

/// <summary>
/// Obtains the service tokens of the outbound calls: client credentials (RFC 6749 §4.4) or token exchange (RFC 8693) against
/// PSO_OAUTH_TOKEN_URI. Tokens are cached under the SHA-256 of their request parameters (and of the subject token), renewed
/// PSO_OAUTH_REFRESH_SKEW_SECONDS before they expire, never served expired; concurrent calls for the same key share one request;
/// failures are not cached. No token, subject token or secret is ever logged.
/// </summary>
public sealed class PsoServiceTokens : IDisposable
{
    public const string ClientCredentialsGrant = "client_credentials";
    public const string TokenExchangeGrant = "urn:ietf:params:oauth:grant-type:token-exchange";
    public const string AccessTokenType = "urn:ietf:params:oauth:token-type:access_token";
    private const int MaxBody = 64 * 1024;
    private const int MaxToken = 16_384;
    private static readonly Regex OAuthError = new("^[A-Za-z0-9_.-]{1,64}\\z", RegexOptions.CultureInvariant);

    private sealed record Entry(string Key, string Token, DateTimeOffset ServeUntil);
    private readonly ServiceCredentialSettings _cfg;
    private readonly HttpClient _http;
    private readonly TimeProvider _clock;
    private readonly ILogger _log;
    private readonly Lock _gate = new();
    private readonly Dictionary<string, LinkedListNode<Entry>> _cache = new(StringComparer.Ordinal);
    private readonly LinkedList<Entry> _order = new();
    private readonly Dictionary<string, Task<string>> _inflight = new(StringComparer.Ordinal);
    private readonly string? _basic;

    public PsoServiceTokens(ServiceCredentialSettings cfg, TimeProvider? clock = null, ILogger? log = null)
    {
        _cfg = cfg; _clock = clock ?? TimeProvider.System; _log = log ?? NullLogger.Instance;
        _http = JwksAccessPolicy.CreateClient(cfg.TokenUri, cfg.CaFile, cfg.PrivateHosts, "token", "PSO_OAUTH_CA_FILE", "PSO_OAUTH_PRIVATE_HOSTS",
            TimeSpan.FromMilliseconds(cfg.TimeoutMs), MaxBody + 1);
        // RFC 6749 §2.3.1: each part form-urlencoded (space as +) before the Basic encoding
        if (cfg.ClientSecretBasic) _basic = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{WebUtility.UrlEncode(cfg.ClientId)}:{WebUtility.UrlEncode(cfg.ClientSecret)}"));
    }

    public int CacheCount { get { lock (_gate) return _cache.Count; } }

    internal static void Register(IServiceCollection services, PsoSettings s)
    {
        if (s.ServiceCredentials is not { } cfg) return;
        services.AddSingleton(sp => new PsoServiceTokens(cfg, sp.GetService<TimeProvider>(), sp.GetService<ILoggerFactory>()?.CreateLogger("Pso.ServiceTokens")));
    }

    /// <summary>The cache key: SHA-256 of the canonical (grant, scope, audience, resource, subject token) — raw tokens are never map keys.</summary>
    internal static string KeyOf(string grant, string? scope, string? audience, string? resource, string? subject) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\n", new[] { grant, scope, audience, resource, subject }.Select(x => x is null ? "-" : $"{x.Length}:{x}")))));

    /// <summary>
    /// The bearer of an outbound call to <paramref name="up"/>, which has a service-credential policy. Refused as upstream_policy (nothing
    /// sent) when the caller's token is passed to a client-credentials upstream or missing for a token-exchange one; upstream_unavailable
    /// when no token could be obtained.
    /// </summary>
    internal async Task<string> AuthorizeAsync(Upstream up, string? callerBearer, CancellationToken ct)
    {
        var auth = up.Auth ?? throw new InvalidOperationException("the upstream has no service-credential policy");
        string? subject = null;
        if (auth.Mode == ServiceAuthMode.ClientCredentials)
        {
            if (callerBearer is not null)
            {
                _log.LogWarning("service call to {Upstream} refused: the upstream uses client credentials, the caller's token is never sent to it", up.Name);
                throw new PsoUpstreamException("upstream_policy", up.Name);
            }
        }
        else
        {
            if (string.IsNullOrEmpty(callerBearer))
            {
                _log.LogWarning("service call to {Upstream} refused: the upstream uses token exchange and no caller token was given", up.Name);
                throw new PsoUpstreamException("upstream_policy", up.Name);
            }
            subject = callerBearer;
        }
        try { return await GetTokenAsync(auth, subject, ct).ConfigureAwait(false); }
        catch (PsoServiceTokenException ex)
        {
            if (ex.OAuthError is null) _log.LogWarning("service token for {Upstream} not obtained: {Failure}", up.Name, ex.Code);
            else _log.LogWarning("service token for {Upstream} not obtained: {Failure} {OAuthError}", up.Name, ex.Code, ex.OAuthError);
            throw new PsoUpstreamException("upstream_unavailable", up.Name, null, ex);
        }
    }

    /// <summary>A valid token for the policy (cached, or obtained now); <paramref name="subject"/> is the caller's token for token exchange.</summary>
    public Task<string> GetTokenAsync(UpstreamAuth auth, string? subject, CancellationToken ct = default)
    {
        var exchange = auth.Mode == ServiceAuthMode.TokenExchange;
        if (exchange && string.IsNullOrEmpty(subject)) throw new ArgumentException("token exchange needs the subject token", nameof(subject));
        var grant = exchange ? TokenExchangeGrant : ClientCredentialsGrant;
        var key = KeyOf(grant, auth.Scope, auth.Audience, auth.Resource, exchange ? subject : null);
        Task<string>? call;
        lock (_gate)
        {
            if (_cache.TryGetValue(key, out var node))
            {
                if (_clock.GetUtcNow() < node.Value.ServeUntil) return Task.FromResult(node.Value.Token);
                _order.Remove(node); _cache.Remove(key);
            }
            if (!_inflight.TryGetValue(key, out call))
            {
                call = FetchAsync(key, grant, auth, exchange ? subject : null);
                _inflight[key] = call;
            }
        }
        return call.WaitAsync(ct);
    }

    /// <summary>The single in-flight request of one key: it stores its result and leaves the in-flight table itself (failures are not cached).</summary>
    private async Task<string> FetchAsync(string key, string grant, UpstreamAuth auth, string? subject)
    {
        await Task.Yield();
        try
        {
            var started = _clock.GetUtcNow();
            var (token, expiresIn) = await RequestAsync(grant, auth, subject).ConfigureAwait(false);
            var end = started + TimeSpan.FromSeconds(expiresIn);
            if (subject is not null && TokenChecks.ClaimsOf(subject).Exp is double exp && exp > 0 && exp < 253_402_300_799)
            {
                var subjectEnd = DateTimeOffset.FromUnixTimeMilliseconds((long)(exp * 1000));
                if (subjectEnd < end) end = subjectEnd;
            }
            var serveUntil = end - TimeSpan.FromSeconds(_cfg.RefreshSkewSeconds);
            lock (_gate)
            {
                var now = _clock.GetUtcNow();
                if (now < serveUntil) Store(key, token, serveUntil, now); // a lifetime within the skew serves this call only
                _inflight.Remove(key);
            }
            return token;
        }
        catch
        {
            lock (_gate) _inflight.Remove(key);
            throw;
        }
    }

    private void Store(string key, string token, DateTimeOffset serveUntil, DateTimeOffset now)
    {
        if (_cache.Remove(key, out var old)) _order.Remove(old);
        if (_cache.Count >= _cfg.CacheMaxEntries)
        {
            for (var n = _order.First; n is not null;)
            {
                var next = n.Next;
                if (n.Value.ServeUntil <= now) { _order.Remove(n); _cache.Remove(n.Value.Key); }
                n = next;
            }
            while (_cache.Count >= _cfg.CacheMaxEntries && _order.First is { } oldest) { _order.RemoveFirst(); _cache.Remove(oldest.Value.Key); }
        }
        _cache[key] = _order.AddLast(new Entry(key, token, serveUntil));
    }

    private async Task<(string Token, double ExpiresIn)> RequestAsync(string grant, UpstreamAuth auth, string? subject)
    {
        var form = new List<KeyValuePair<string, string>> { new("grant_type", grant) };
        if (subject is not null) { form.Add(new("subject_token", subject)); form.Add(new("subject_token_type", AccessTokenType)); }
        if (auth.Scope is not null) form.Add(new("scope", auth.Scope));
        if (auth.Audience is not null) form.Add(new("audience", auth.Audience));
        if (auth.Resource is not null) form.Add(new("resource", auth.Resource));
        if (_basic is null) { form.Add(new("client_id", _cfg.ClientId)); form.Add(new("client_secret", _cfg.ClientSecret)); }

        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(_cfg.TimeoutMs));
        byte[] body;
        int status;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, _cfg.TokenUri) { Content = new FormUrlEncodedContent(form) };
            if (_basic is not null) req.Headers.Authorization = new AuthenticationHeaderValue("Basic", _basic);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            using var res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token).ConfigureAwait(false);
            status = (int)res.StatusCode;
            if (status is >= 300 and < 400) throw new PsoServiceTokenException("redirect");
            if (res.Content.Headers.ContentLength > MaxBody) throw new PsoServiceTokenException("too_large");
            await using var stream = await res.Content.ReadAsStreamAsync(cts.Token).ConfigureAwait(false);
            using var buffer = new MemoryStream();
            var chunk = new byte[8192];
            int read;
            while ((read = await stream.ReadAsync(chunk, cts.Token).ConfigureAwait(false)) > 0)
            {
                buffer.Write(chunk, 0, read);
                if (buffer.Length > MaxBody) throw new PsoServiceTokenException("too_large");
            }
            body = buffer.ToArray();
        }
        catch (PsoServiceTokenException) { throw; }
        catch (OperationCanceledException) { throw new PsoServiceTokenException("timeout"); }
        catch (Exception ex) when (ex is HttpRequestException or IOException or SocketException or AuthenticationException) { throw new PsoServiceTokenException(Classify(ex)); }

        JsonDocument? doc = null;
        try { doc = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 16 }); }
        catch (JsonException) { }
        using (doc)
        {
            var root = doc?.RootElement;
            if (status != 200)
            {
                string? error = root is { ValueKind: JsonValueKind.Object } r && r.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String && e.GetString() is { } s && OAuthError.IsMatch(s) ? s : null;
                throw new PsoServiceTokenException($"status_{status}", error);
            }
            if (root is not { ValueKind: JsonValueKind.Object } o) throw new PsoServiceTokenException("invalid_response");
            if (!o.TryGetProperty("access_token", out var at) || at.ValueKind != JsonValueKind.String || at.GetString() is not { Length: > 0 and <= MaxToken } token || token.Any(ch => ch is < '\x21' or > '\x7e'))
                throw new PsoServiceTokenException("invalid_response");
            if (!o.TryGetProperty("token_type", out var tt) || tt.ValueKind != JsonValueKind.String || !string.Equals(tt.GetString(), "Bearer", StringComparison.OrdinalIgnoreCase))
                throw new PsoServiceTokenException("token_type");
            var expiresIn = 60.0;
            if (o.TryGetProperty("expires_in", out var ei))
            {
                if (ei.ValueKind != JsonValueKind.Number || !ei.TryGetDouble(out expiresIn) || !double.IsFinite(expiresIn) || expiresIn <= 0 || expiresIn > 100L * 365 * 24 * 3600)
                    throw new PsoServiceTokenException("invalid_response");
            }
            return (token, expiresIn);
        }
    }

    /// <summary>The stable failure code of a transport failure: tls, blocked_address, dns or network.</summary>
    internal static string Classify(Exception ex)
    {
        for (Exception? e = ex; e is not null; e = e.InnerException)
        {
            if (e is AuthenticationException) return "tls";
            if (e is HttpRequestException && e.Message.Contains("otherwise blocked address", StringComparison.Ordinal)) return "blocked_address";
            if (e is SocketException se && se.SocketErrorCode is SocketError.HostNotFound or SocketError.NoData or SocketError.TryAgain) return "dns";
            if (e is HttpRequestException { HttpRequestError: HttpRequestError.NameResolutionError }) return "dns";
        }
        return "network";
    }

    public void Dispose() => _http.Dispose();
}
