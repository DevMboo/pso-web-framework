using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Pso.Security;

/// <summary>
/// RFC 7662 token introspection settings (PSO_JWT_INTROSPECTION_*). The client secret is never printed: <see cref="ToString"/> leaves it out.
/// </summary>
public sealed record IntrospectionSettings(Uri Uri, string ClientId, string ClientSecret, int TimeoutMs, int CacheTtlSeconds, int NegativeCacheTtlSeconds,
    int CacheMaxEntries, bool FailOpen, string? CaFile, string[] PrivateHosts)
{
    public override string ToString() =>
        $"IntrospectionSettings {{ Uri = {Uri}, ClientId = {ClientId}, TimeoutMs = {TimeoutMs}, CacheTtlSeconds = {CacheTtlSeconds}, NegativeCacheTtlSeconds = {NegativeCacheTtlSeconds}, CacheMaxEntries = {CacheMaxEntries}, OnFailure = {(FailOpen ? "open" : "closed")} }}";
}

/// <summary>
/// The opt-in checks that run after the local JWT validation succeeded: the operator's revocation list (PSO_JWT_REVOCATION_FILE) and RFC 7662
/// introspection (PSO_JWT_INTROSPECTION_URI). Nothing changes when neither is configured.
/// </summary>
public sealed record TokenCheckSettings(string? RevocationFile, int RevocationReloadSeconds, IntrospectionSettings? Introspection)
{
    public static readonly TokenCheckSettings None = new(null, 5, null);
    public bool Enabled => RevocationFile is not null || Introspection is not null;

    private static readonly string[] IntrospectionVariables =
    [
        "PSO_JWT_INTROSPECTION_CLIENT_ID", "PSO_JWT_INTROSPECTION_CLIENT_SECRET", "PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE", "PSO_JWT_INTROSPECTION_TIMEOUT_MS",
        "PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", "PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS", "PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES",
        "PSO_JWT_INTROSPECTION_ON_FAILURE", "PSO_JWT_INTROSPECTION_CA_FILE", "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS",
    ];
    private static readonly Regex Digits = new("^[0-9]{1,9}\\z", RegexOptions.CultureInvariant);

    /// <summary>Reads and validates the variables; every problem names the variable and never a secret value.</summary>
    internal static TokenCheckSettings Load(Func<string, string> get, bool production, bool jwtConfigured, Regex hostPort, List<string> p)
    {
        int Number(string name, int d, int min, int max)
        {
            var raw = get(name).Trim();
            if (raw.Length == 0) return d;
            if (!Digits.IsMatch(raw) || !int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var v) || v < min || v > max)
            {
                p.Add($"{name} must be a whole number between {min} and {max}");
                return d;
            }
            return v;
        }

        string? file = get("PSO_JWT_REVOCATION_FILE") is { Length: > 0 } f ? f : null;
        var reload = Number("PSO_JWT_REVOCATION_RELOAD_SECONDS", 5, 1, 300);
        if (file is null && get("PSO_JWT_REVOCATION_RELOAD_SECONDS").Length > 0) p.Add("PSO_JWT_REVOCATION_RELOAD_SECONDS has no effect without PSO_JWT_REVOCATION_FILE");
        if (file is not null)
        {
            if (!jwtConfigured) p.Add("PSO_JWT_REVOCATION_FILE needs JWT validation (PSO_JWT_ISSUER, PSO_JWT_AUDIENCE, PSO_JWT_JWKS_URI)");
            try { RevocationList.Load(file); }
            catch (RevocationListException ex) { p.Add($"PSO_JWT_REVOCATION_FILE: {ex.Message}"); }
        }

        IntrospectionSettings? intro = null;
        var uriRaw = get("PSO_JWT_INTROSPECTION_URI");
        if (uriRaw.Length == 0)
        {
            foreach (var v in IntrospectionVariables) if (get(v).Length > 0) p.Add($"{v} has no effect without PSO_JWT_INTROSPECTION_URI");
        }
        else
        {
            if (!jwtConfigured) p.Add("PSO_JWT_INTROSPECTION_URI needs JWT validation (PSO_JWT_ISSUER, PSO_JWT_AUDIENCE, PSO_JWT_JWKS_URI)");
            var privateHosts = (get("PSO_JWT_INTROSPECTION_PRIVATE_HOSTS")).Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Select(x => x.ToLowerInvariant()).ToArray();
            foreach (var h in privateHosts) if (!hostPort.IsMatch(h)) p.Add($"PSO_JWT_INTROSPECTION_PRIVATE_HOSTS: \"{h}\" is not host:port (the port is required; no wildcards, schemes or paths)");
            var uri = UriProblem(uriRaw, production, privateHosts, out var why);
            if (why is not null) p.Add($"PSO_JWT_INTROSPECTION_URI: {why}");

            var clientId = get("PSO_JWT_INTROSPECTION_CLIENT_ID");
            if (clientId.Length == 0) p.Add("PSO_JWT_INTROSPECTION_CLIENT_ID is required when PSO_JWT_INTROSPECTION_URI is set");
            var inline = get("PSO_JWT_INTROSPECTION_CLIENT_SECRET");
            var secretFile = get("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE");
            var secret = "";
            if (inline.Length > 0 && secretFile.Length > 0) p.Add("PSO_JWT_INTROSPECTION_CLIENT_SECRET and PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE are exclusive: set only one");
            else if (inline.Length > 0) secret = inline;
            else if (secretFile.Length > 0)
            {
                try
                {
                    var info = new FileInfo(secretFile);
                    if (!info.Exists) p.Add($"PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: {secretFile} does not exist");
                    else if (info.Length > 4096) p.Add($"PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: {secretFile} is larger than 4 KiB");
                    else
                    {
                        secret = File.ReadAllText(secretFile).Trim();
                        if (secret.Length == 0) p.Add($"PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: {secretFile} is empty");
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { p.Add($"PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE: {secretFile} cannot be read ({ex.GetType().Name})"); }
            }
            else p.Add("PSO_JWT_INTROSPECTION_CLIENT_SECRET or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE is required when PSO_JWT_INTROSPECTION_URI is set");

            var timeout = Number("PSO_JWT_INTROSPECTION_TIMEOUT_MS", 2000, 100, 10_000);
            var ttl = Number("PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", 60, 0, 3600);
            var negative = Number("PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS", 300, 0, 3600);
            var max = Number("PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES", 10_000, 1, 100_000);
            var onFailure = get("PSO_JWT_INTROSPECTION_ON_FAILURE").Trim();
            if (onFailure.Length > 0 && onFailure is not ("closed" or "open")) p.Add("PSO_JWT_INTROSPECTION_ON_FAILURE must be closed or open");
            var ca = get("PSO_JWT_INTROSPECTION_CA_FILE") is { Length: > 0 } c ? c : null;
            if (ca is not null && !File.Exists(ca)) p.Add($"PSO_JWT_INTROSPECTION_CA_FILE: {ca} does not exist");
            if (uri is not null) intro = new IntrospectionSettings(uri, clientId, secret, timeout, ttl, negative, max, onFailure == "open", ca, privateHosts);
        }
        return new TokenCheckSettings(file, reload, intro);
    }

    /// <summary>https; plain http only for a loopback host outside production; no credentials; a literal blocked address needs an approval.</summary>
    internal static Uri? UriProblem(string raw, bool production, string[] privateHosts, out string? why)
    {
        why = null;
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u) || string.IsNullOrEmpty(u.Host) || u.Scheme is not ("http" or "https")) { why = "must be an absolute http(s) URL"; return null; }
        if (!string.IsNullOrEmpty(u.UserInfo)) { why = "credentials in the URL are not allowed"; return null; }
        var host = u.Host.Trim('[', ']');
        var literal = IPAddress.TryParse(host, out var ip) ? ip : null;
        var loopback = host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || (literal is not null && IPAddress.IsLoopback(literal));
        if (u.Scheme == "http" && !(loopback && !production))
        {
            why = production && loopback ? "plain http is refused in production (use https)" : "must use https (plain http is accepted only for a loopback host outside production)";
            return null;
        }
        if (literal is not null && JwksAccessPolicy.Blocked(literal) && !JwksAccessPolicy.Approved(u, privateHosts))
        {
            why = "the host is a private, link-local, metadata or otherwise blocked address (approve it with PSO_JWT_INTROSPECTION_PRIVATE_HOSTS = host:port)";
            return null;
        }
        return u;
    }
}

public sealed class RevocationListException(string message) : Exception(message);

/// <summary>The operator's revocation list: revoked token ids and per-subject cut-off times (see support/fixtures/contracts/revocation).</summary>
public sealed class RevocationList
{
    public const long MaxBytes = 4 * 1024 * 1024;
    private static readonly Regex DateTimeWithZone = new("^\\d{4}-\\d{2}-\\d{2}[Tt ]\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?([Zz]|[+-]\\d{2}:\\d{2})\\z", RegexOptions.CultureInvariant);
    private readonly HashSet<string> _jti;
    private readonly Dictionary<string, double> _subjects;

    private RevocationList(HashSet<string> jti, Dictionary<string, double> subjects) { _jti = jti; _subjects = subjects; }

    public static readonly RevocationList Empty = new([], []);
    public int Count => _jti.Count + _subjects.Count;

    public static RevocationList Load(string path)
    {
        byte[] bytes;
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists) throw new RevocationListException($"{path} does not exist");
            if (info.Length > MaxBytes) throw new RevocationListException($"{path} is larger than 4 MiB");
            bytes = File.ReadAllBytes(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { throw new RevocationListException($"{path} cannot be read ({ex.GetType().Name})"); }
        return Parse(bytes);
    }

    public static RevocationList Parse(ReadOnlySpan<byte> utf8)
    {
        if (utf8.Length > MaxBytes) throw new RevocationListException("the list is larger than 4 MiB");
        JsonDocument doc;
        try { doc = JsonDocument.Parse(utf8.ToArray(), new JsonDocumentOptions { MaxDepth = 8 }); }
        catch (JsonException) { throw new RevocationListException("the list is not JSON"); }
        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw new RevocationListException("the list must be a JSON object");
            var jti = new HashSet<string>(StringComparer.Ordinal);
            var subjects = new Dictionary<string, double>(StringComparer.Ordinal);
            foreach (var prop in root.EnumerateObject())
            {
                if (prop.Name == "jti")
                {
                    if (prop.Value.ValueKind != JsonValueKind.Array) throw new RevocationListException("\"jti\" must be a list of strings");
                    if (prop.Value.GetArrayLength() > 100_000) throw new RevocationListException("\"jti\" has more than 100000 entries");
                    foreach (var x in prop.Value.EnumerateArray())
                    {
                        if (x.ValueKind != JsonValueKind.String) throw new RevocationListException("\"jti\" must be a list of strings");
                        var s = x.GetString()!;
                        if (s.Length is 0 or > 512) throw new RevocationListException("a \"jti\" entry must have 1 to 512 characters");
                        jti.Add(s);
                    }
                }
                else if (prop.Name == "subjects")
                {
                    if (prop.Value.ValueKind != JsonValueKind.Array) throw new RevocationListException("\"subjects\" must be a list of objects");
                    if (prop.Value.GetArrayLength() > 10_000) throw new RevocationListException("\"subjects\" has more than 10000 entries");
                    foreach (var x in prop.Value.EnumerateArray())
                    {
                        if (x.ValueKind != JsonValueKind.Object) throw new RevocationListException("a \"subjects\" entry must be an object");
                        string? sub = null; double? before = null;
                        foreach (var f in x.EnumerateObject())
                        {
                            if (f.Name == "sub" && sub is null && f.Value.ValueKind == JsonValueKind.String && f.Value.GetString() is { Length: > 0 and <= 512 } s) sub = s;
                            else if (f.Name == "issuedBefore" && before is null && Cutoff(f.Value) is double b) before = b;
                            else throw new RevocationListException("a \"subjects\" entry has exactly \"sub\" (1 to 512 characters) and \"issuedBefore\" (epoch seconds or an RFC 3339 time with a zone)");
                        }
                        if (sub is null || before is null) throw new RevocationListException("a \"subjects\" entry has exactly \"sub\" and \"issuedBefore\"");
                        subjects[sub] = subjects.TryGetValue(sub, out var prev) ? Math.Max(prev, before.Value) : before.Value;
                    }
                }
                else throw new RevocationListException($"unknown key \"{(prop.Name.Length > 40 ? prop.Name[..40] : prop.Name)}\" (only \"jti\" and \"subjects\")");
            }
            return new RevocationList(jti, subjects);
        }
    }

    private static double? Cutoff(JsonElement v)
    {
        if (v.ValueKind == JsonValueKind.Number) return v.TryGetInt64(out var n) ? n : null;
        if (v.ValueKind == JsonValueKind.String && v.GetString() is string s && DateTimeWithZone.IsMatch(s)
            && DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.None, out var t)) return t.ToUnixTimeMilliseconds() / 1000.0;
        return null;
    }

    /// <summary>A listed jti (exact) is revoked; a listed subject's token is revoked when it has no numeric iat or iat &lt; issuedBefore.</summary>
    public bool IsRevoked(string? sub, string? jti, double? iat)
    {
        if (jti is not null && _jti.Contains(jti)) return true;
        if (sub is not null && _subjects.TryGetValue(sub, out var before)) return iat is null || iat.Value < before;
        return false;
    }
}

/// <summary>The revocation file, re-read when its modification time or size changed (checked at most every RELOAD_SECONDS); an invalid replacement is ignored.</summary>
public sealed class RevocationStore
{
    private readonly string _path;
    private readonly TimeSpan _interval;
    private readonly TimeProvider _clock;
    private readonly ILogger _log;
    private readonly Lock _gate = new();
    private RevocationList _list;
    private (DateTime Mtime, long Size) _stamp;
    private DateTimeOffset _checked;

    public RevocationStore(string path, int reloadSeconds, TimeProvider? clock = null, ILogger? log = null)
    {
        _path = path; _interval = TimeSpan.FromSeconds(reloadSeconds); _clock = clock ?? TimeProvider.System; _log = log ?? NullLogger.Instance;
        _stamp = Stamp();
        try { _list = RevocationList.Load(path); }
        catch (RevocationListException ex) { throw new PsoConfigurationException([$"PSO_JWT_REVOCATION_FILE: {ex.Message}"]); }
        _checked = _clock.GetUtcNow();
    }

    private (DateTime, long) Stamp()
    {
        var info = new FileInfo(_path);
        return info.Exists ? (info.LastWriteTimeUtc, info.Length) : (DateTime.MinValue, -1);
    }

    public RevocationList Current
    {
        get
        {
            lock (_gate)
            {
                var now = _clock.GetUtcNow();
                if (now - _checked < _interval) return _list;
                _checked = now;
                try
                {
                    var stamp = Stamp();
                    if (stamp == _stamp) return _list;
                    _list = RevocationList.Load(_path);
                    _stamp = stamp;
                    _log.LogInformation("token revocation list reloaded ({Entries} entries)", _list.Count);
                }
                catch (Exception ex) when (ex is RevocationListException or IOException or UnauthorizedAccessException)
                {
                    _log.LogWarning("the replacement token revocation list was ignored, the last valid list keeps applying: {Reason}", ex.Message);
                }
                return _list;
            }
        }
    }
}

public enum IntrospectionOutcome { Active, Inactive, Failure }

/// <summary>RFC 7662 introspection with a bounded cache keyed by the token's SHA-256; failures are never cached.</summary>
public sealed class TokenIntrospector : IDisposable
{
    private sealed record Entry(string Key, bool Active, DateTimeOffset Expires);
    private readonly IntrospectionSettings _cfg;
    private readonly HttpClient _http;
    private readonly TimeProvider _clock;
    private readonly ILogger _log;
    private readonly Lock _gate = new();
    private readonly Dictionary<string, LinkedListNode<Entry>> _cache = new(StringComparer.Ordinal);
    private readonly LinkedList<Entry> _order = new();
    private readonly Dictionary<string, Task<(IntrospectionOutcome, double?)>> _inflight = new(StringComparer.Ordinal);
    private readonly string _authorization;

    public TokenIntrospector(IntrospectionSettings cfg, TimeProvider? clock = null, ILogger? log = null)
    {
        _cfg = cfg; _clock = clock ?? TimeProvider.System; _log = log ?? NullLogger.Instance;
        _http = JwksAccessPolicy.CreateClient(cfg.Uri, cfg.CaFile, cfg.PrivateHosts, "introspection", "PSO_JWT_INTROSPECTION_CA_FILE", "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS",
            TimeSpan.FromMilliseconds(cfg.TimeoutMs), 64 * 1024);
        _authorization = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{WebUtility.UrlEncode(cfg.ClientId)}:{WebUtility.UrlEncode(cfg.ClientSecret)}"));
    }

    public int CacheCount { get { lock (_gate) return _cache.Count; } }

    /// <summary>The positive cache lifetime: min(CACHE_TTL, jwt exp - now, response exp - now).</summary>
    public static TimeSpan ActiveTtl(int cacheTtlSeconds, double? jwtExp, double? responseExp, DateTimeOffset now)
    {
        var nowS = now.ToUnixTimeMilliseconds() / 1000.0;
        var ttl = (double)cacheTtlSeconds;
        if (jwtExp is null) return TimeSpan.Zero;
        ttl = Math.Min(ttl, jwtExp.Value - nowS);
        if (responseExp is double r) ttl = Math.Min(ttl, r - nowS);
        return ttl > 0 ? TimeSpan.FromSeconds(ttl) : TimeSpan.Zero;
    }

    /// <summary>The negative cache lifetime: min(NEGATIVE_CACHE_TTL, jwt exp - now).</summary>
    public static TimeSpan InactiveTtl(int negativeTtlSeconds, double? jwtExp, DateTimeOffset now)
    {
        if (jwtExp is null) return TimeSpan.Zero;
        var ttl = Math.Min(negativeTtlSeconds, jwtExp.Value - now.ToUnixTimeMilliseconds() / 1000.0);
        return ttl > 0 ? TimeSpan.FromSeconds(ttl) : TimeSpan.Zero;
    }

    public static string KeyOf(string token) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    public async Task<IntrospectionOutcome> CheckAsync(string token, string? sub, double? jwtExp)
    {
        var key = KeyOf(token);
        Task<(IntrospectionOutcome, double?)> call;
        lock (_gate)
        {
            if (_cache.TryGetValue(key, out var node))
            {
                if (node.Value.Expires > _clock.GetUtcNow()) return node.Value.Active ? IntrospectionOutcome.Active : IntrospectionOutcome.Inactive;
                _order.Remove(node); _cache.Remove(key);
            }
            if (!_inflight.TryGetValue(key, out call!))
            {
                call = CallAsync(token, sub);
                _inflight[key] = call;
            }
        }
        (IntrospectionOutcome outcome, double? responseExp) result;
        try { result = await call.ConfigureAwait(false); }
        finally { lock (_gate) { if (_inflight.TryGetValue(key, out var t) && t == call) _inflight.Remove(key); } }
        if (result.outcome == IntrospectionOutcome.Failure) return result.outcome;
        var now = _clock.GetUtcNow();
        var ttl = result.outcome == IntrospectionOutcome.Active ? ActiveTtl(_cfg.CacheTtlSeconds, jwtExp, result.responseExp, now) : InactiveTtl(_cfg.NegativeCacheTtlSeconds, jwtExp, now);
        if (ttl > TimeSpan.Zero) Store(key, result.outcome == IntrospectionOutcome.Active, now + ttl, now);
        return result.outcome;
    }

    private void Store(string key, bool active, DateTimeOffset expires, DateTimeOffset now)
    {
        lock (_gate)
        {
            if (_cache.Remove(key, out var old)) _order.Remove(old);
            if (_cache.Count >= _cfg.CacheMaxEntries)
            {
                for (var n = _order.First; n is not null;)
                {
                    var next = n.Next;
                    if (n.Value.Expires <= now) { _order.Remove(n); _cache.Remove(n.Value.Key); }
                    n = next;
                }
                while (_cache.Count >= _cfg.CacheMaxEntries && _order.First is { } oldest) { _order.RemoveFirst(); _cache.Remove(oldest.Value.Key); }
            }
            _cache[key] = _order.AddLast(new Entry(key, active, expires));
        }
    }

    private async Task<(IntrospectionOutcome, double?)> CallAsync(string token, string? sub)
    {
        await Task.Yield();
        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(_cfg.TimeoutMs));
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, _cfg.Uri)
            {
                Content = new FormUrlEncodedContent([new("token", token), new("token_type_hint", "access_token")]),
            };
            req.Headers.Authorization = new AuthenticationHeaderValue("Basic", _authorization);
            req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            using var res = await _http.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token).ConfigureAwait(false);
            if (res.StatusCode != HttpStatusCode.OK) return Fail($"status {(int)res.StatusCode}");
            var body = await res.Content.ReadAsByteArrayAsync(cts.Token).ConfigureAwait(false);
            if (body.Length > 64 * 1024) return Fail("response body too large");
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("active", out var active) || active.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                return Fail("the response has no boolean \"active\"");
            if (active.ValueKind == JsonValueKind.False) return (IntrospectionOutcome.Inactive, null);
            if (root.TryGetProperty("sub", out var rs) && rs.ValueKind == JsonValueKind.String && !string.Equals(rs.GetString(), sub, StringComparison.Ordinal))
            {
                _log.LogWarning("token introspection: the response subject differs from the token subject; the token is treated as inactive");
                return (IntrospectionOutcome.Inactive, null);
            }
            double? exp = root.TryGetProperty("exp", out var e) && e.ValueKind == JsonValueKind.Number ? e.GetDouble() : null;
            return (IntrospectionOutcome.Active, exp);
        }
        catch (OperationCanceledException) { return Fail("timeout"); }
        catch (Exception ex) when (ex is HttpRequestException or JsonException or IOException or SocketException or InvalidOperationException) { return Fail(ex.GetType().Name); }
    }

    private (IntrospectionOutcome, double?) Fail(string why)
    {
        _log.LogWarning("token introspection failed: {Reason}", why);
        return (IntrospectionOutcome.Failure, null);
    }

    public void Dispose() => _http.Dispose();
}

/// <summary>The verdict of the token checks; the reason goes to logs only, never to the client.</summary>
public readonly record struct TokenCheckResult(bool Accepted, string? Reason);

/// <summary>Runs the configured checks in order: revocation list, then introspection.</summary>
public sealed class TokenChecks : IDisposable
{
    private readonly RevocationStore? _revocation;
    private readonly TokenIntrospector? _introspector;
    private readonly bool _failOpen;
    private readonly ILogger _log;

    public TokenChecks(TokenCheckSettings s, TimeProvider? clock = null, ILogger? log = null)
    {
        _log = log ?? NullLogger.Instance;
        if (s.RevocationFile is not null) _revocation = new RevocationStore(s.RevocationFile, s.RevocationReloadSeconds, clock, _log);
        if (s.Introspection is not null) { _introspector = new TokenIntrospector(s.Introspection, clock, _log); _failOpen = s.Introspection.FailOpen; }
    }

    internal TokenIntrospector? Introspector => _introspector;

    /// <summary>Checks a token whose signature, issuer, audience and lifetime were already accepted (the compact JWT).</summary>
    public async Task<TokenCheckResult> CheckAsync(string token)
    {
        var (sub, jti, iat, exp) = ClaimsOf(token);
        if (_revocation is not null && _revocation.Current.IsRevoked(sub, jti, iat)) return Reject("revoked");
        if (_introspector is not null)
        {
            switch (await _introspector.CheckAsync(token, sub, exp).ConfigureAwait(false))
            {
                case IntrospectionOutcome.Inactive: return Reject("inactive");
                case IntrospectionOutcome.Failure when !_failOpen: return Reject("introspection_unavailable");
                case IntrospectionOutcome.Failure:
                    _log.LogWarning("token introspection is unavailable; the locally validated token is accepted (PSO_JWT_INTROSPECTION_ON_FAILURE=open)");
                    break;
            }
        }
        return new TokenCheckResult(true, null);
    }

    private TokenCheckResult Reject(string reason)
    {
        _log.LogInformation("token rejected by the token checks: {Reason}", reason);
        return new TokenCheckResult(false, reason);
    }

    /// <summary>sub and jti when they are strings; iat and exp when they are numbers (from the payload of the compact JWT).</summary>
    internal static (string? Sub, string? Jti, double? Iat, double? Exp) ClaimsOf(string token)
    {
        var parts = token.Split('.');
        if (parts.Length < 2) return (null, null, null, null);
        try
        {
            using var doc = JsonDocument.Parse(Microsoft.IdentityModel.Tokens.Base64UrlEncoder.DecodeBytes(parts[1]));
            var r = doc.RootElement;
            if (r.ValueKind != JsonValueKind.Object) return (null, null, null, null);
            string? Str(string n) => r.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
            double? Num(string n) => r.TryGetProperty(n, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : null;
            return (Str("sub"), Str("jti"), Num("iat"), Num("exp"));
        }
        catch (Exception ex) when (ex is JsonException or FormatException or ArgumentException) { return (null, null, null, null); }
    }

    public void Dispose() => _introspector?.Dispose();
}
