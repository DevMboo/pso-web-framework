using System.Text.RegularExpressions;
using Pso.Dispatch;

namespace Pso;

/// <summary>Raised at start-up when the PSO configuration is invalid; every problem is listed together.</summary>
public sealed class PsoConfigurationException(IReadOnlyList<string> problems, string code = "PSO_CONFIG_INVALID")
    : Exception("invalid PSO configuration:\n - " + string.Join("\n - ", problems))
{
    public IReadOnlyList<string> Problems { get; } = problems;
    public string Code { get; } = code;
}

public sealed record TlsSettings(string? CertFile, string? KeyFile, string? ClientCaFile, bool RequireClientCertificate)
{
    public bool Enabled => !string.IsNullOrEmpty(CertFile) && !string.IsNullOrEmpty(KeyFile);
}

public sealed record JwtSettings(string Issuer, string Audience, string JwksUri, string[] Algorithms, string? CaFile, string[] PrivateHosts, string RolesClaim, int ClockSkewSeconds)
{
    public bool Configured => Issuer.Length > 0 || Audience.Length > 0 || JwksUri.Length > 0;
}

public sealed record DatabaseSettings(string Host, int Port, string Name, string User, string Password, string SslMode, int PoolSize)
{
    /// <summary>The Npgsql connection string (UTC sessions; the password comes from the mounted secret).</summary>
    public string ConnectionString => $"Host={Host};Port={Port};Database={Name};Username={User};Password={Password};SSL Mode={SslMode switch { "require" => "Require", "verify-full" => "VerifyFull", "verify-ca" => "VerifyCA", "disable" => "Disable", _ => "Prefer" }};Maximum Pool Size={PoolSize};Timezone=UTC";
    public override string ToString() => $"DatabaseSettings {{ Host = {Host}, Port = {Port}, Name = {Name}, User = {User} }}";
}

public sealed record DispatchSettings(bool Enabled, string Provider, string RedisUrl, string RabbitMqUrl, string[] KafkaBrokers, bool KafkaSsl, string ExchangePrefix,
    int Concurrency, int BatchSize, int MaxAttempts, int InitialDelayMs, int MaxDelayMs, double Multiplier, bool DeadLetter, int MaxMessageBytes,
    string IdempotencyStore, string IdempotencyRedisUrl, long IdempotencyTtlMs, int IdempotencyLeaseMs, int ShutdownTimeoutMs,
    bool OutboxEnabled, int OutboxBatchSize, int OutboxMaxAttempts, int OutboxPollMs, DispatchTrust Trust)
{
    /// <summary>"inline" (default: in-process back-off, today's behaviour) or "delayed" (broker-side redelivery): PSO_DISPATCH_RETRY_MODE.</summary>
    public string RetryMode { get; init; } = DispatchRetry.Inline;
    /// <summary>Explicit delays after attempt 1, 2, ... (the last one repeats); empty = the back-off numbers: PSO_DISPATCH_RETRY_DELAYS=5s,30s,5m.</summary>
    public IReadOnlyList<TimeSpan> RetryDelays { get; init; } = [];
    public DispatchRetryPolicy RetryPolicy => new(RetryMode, Math.Max(1, MaxAttempts), [.. RetryDelays.Select(d => (int)d.TotalMilliseconds)], InitialDelayMs, MaxDelayMs, Multiplier);
    /// <summary>Background sampling of consumer lag and dead-letter depth (PSO_DISPATCH_BACKLOG_INTERVAL, PSO_DISPATCH_BACKLOG_TIMEOUT); interval 0 = off.</summary>
    public BacklogSettings Backlog { get; init; } = BacklogSettings.Default;
    public override string ToString() => $"DispatchSettings {{ Enabled = {Enabled}, Provider = {Provider} }}";
}

public sealed record Upstream(string Name, string Host, int Port, bool Tls, string? CaFile, string? CertFile, string? KeyFile, string Prefix)
{
    public Uri BaseAddress => new($"{(Tls ? "https" : "http")}://{Host}:{Port}{Prefix}/");
    /// <summary>The service-credential policy of the calls to this upstream (PSO_UPSTREAM_&lt;NAME&gt;_AUTH); null = none (the calls are unchanged).</summary>
    public Pso.Http.UpstreamAuth? Auth { get; init; }
    /// <summary>Retries and circuit breaker of the calls to this upstream (PSO_UPSTREAM_&lt;NAME&gt;_RETRY_*, _CIRCUIT_*).</summary>
    public Pso.Http.UpstreamResilience Resilience { get; init; } = Pso.Http.UpstreamResilience.Default;
}

public sealed record RateLimitSettings(bool Enabled, int Limit, int WindowSeconds, int Burst, string[] TrustedProxies);

/// <summary>
/// The PSO service configuration from the environment the PSO infrastructure provides: the same variables for every runtime
/// (PSO_SERVICE_NAME, PSO_ENV, PORT, PSO_SERVICE_PREFIX, PSO_TLS_*, PSO_JWT_*, PSO_DB_*, PSO_DISPATCH_*, PSO_UPSTREAM_*, PSO_RATE_LIMIT_*,
/// PSO_LOG_*, PSO_SECRET_FILES). Secrets never come from a configuration file.
/// </summary>
public sealed record PsoSettings(string Service, string Environment, string Host, int Port, string Prefix, TlsSettings Tls, JwtSettings Jwt, DatabaseSettings Database,
    DispatchSettings Dispatch, IReadOnlyDictionary<string, Upstream> Upstreams, RateLimitSettings RateLimit, string LogLevel, string LogFormat,
    string CorrelationHeader, long MaxBodyBytes, string[] CorsOrigins)
{
    public static readonly string[] Asymmetric = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"];
    internal static readonly Regex HostPort = new("^(\\[[0-9a-f:]+\\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?):\\d{1,5}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex ServiceName = new("^[a-z][a-z0-9]*(-[a-z0-9]+)*\\z", RegexOptions.CultureInvariant);
    private static readonly Regex SecretName = new("^[A-Za-z_][A-Za-z0-9_]*\\z", RegexOptions.CultureInvariant);
    private static readonly Regex UpstreamVar = new("^PSO_UPSTREAM_([A-Z0-9_]+)\\z", RegexOptions.CultureInvariant);

    public bool Production => Environment == "production";
    /// <summary>OpenTelemetry tracing (OTEL_* variables; export only with an endpoint).</summary>
    public Pso.Observability.TracingSettings Tracing { get; init; } = new("pso", null, "http/protobuf", new Dictionary<string, string>(), true);
    /// <summary>The opt-in revocation list and RFC 7662 introspection that run after the local JWT validation (PSO_JWT_REVOCATION_*, PSO_JWT_INTROSPECTION_*).</summary>
    public Pso.Security.TokenCheckSettings TokenChecks { get; init; } = Pso.Security.TokenCheckSettings.None;
    /// <summary>The service's own OAuth client for outbound service credentials (PSO_OAUTH_*); null when no upstream uses them.</summary>
    public Pso.Http.ServiceCredentialSettings? ServiceCredentials { get; init; }

    private static string[] List(string? v) => (v ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    private static bool Bool(string? v, bool d) => string.IsNullOrEmpty(v) ? d : v.Trim().ToLowerInvariant() is "1" or "true" or "yes" or "on";
    private static int Int(string? v, int d) => int.TryParse(v, out var i) ? i : d;

    public static string NormalizePrefix(string raw, List<string> problems, string variable = "PSO_SERVICE_PREFIX")
    {
        var p = Regex.Replace(raw.Trim(), "/+", "/");
        if (p is "" or "/") return "";
        if (!p.StartsWith('/')) p = "/" + p;
        p = p.TrimEnd('/');
        if (!Regex.IsMatch(p, "^(/[a-z0-9][a-z0-9._~-]*)+\\z") || p.Split('/').Any(s => s is "." or ".."))
        {
            problems.Add($"{variable}: invalid prefix \"{raw}\" (lower-case letters, digits and . _ ~ - separated by /)");
            return "";
        }
        return p;
    }

    /// <summary>https is required except for loopback (development); credentials in the URL are never allowed.</summary>
    public static string? JwksProblem(string raw)
    {
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u) || string.IsNullOrEmpty(u.Host)) return "must be an absolute URL";
        if (!string.IsNullOrEmpty(u.UserInfo)) return "credentials in the URL are not allowed";
        var loopback = u.Host is "localhost" or "127.0.0.1" or "[::1]" or "::1";
        return u.Scheme == "https" || (u.Scheme == "http" && loopback) ? null : "must use https (plain http is accepted only for loopback in development)";
    }

    /// <summary>PSO_SECRET_FILES=DB_PASSWORD,REDIS_URL: the file /run/secrets/&lt;NAME&gt; becomes the variable &lt;NAME&gt; (the Node runtime's contract); never logged.</summary>
    public static Dictionary<string, string> ReadSecretFiles(IReadOnlyDictionary<string, string> env, string directory = "/run/secrets")
    {
        var out_ = new Dictionary<string, string>();
        foreach (var name in List(env.GetValueOrDefault("PSO_SECRET_FILES")))
        {
            if (!SecretName.IsMatch(name)) throw new PsoConfigurationException([$"PSO_SECRET_FILES: \"{name}\" is not a secret name (letters, digits and _)"]);
            var f = Path.Combine(directory, name);
            try { out_[name] = File.ReadAllText(f).Trim(); }
            catch (IOException ex) { throw new PsoConfigurationException([$"PSO_SECRET_FILES: {f} cannot be read ({ex.GetType().Name})"]); }
        }
        return out_;
    }

    public static PsoSettings FromEnvironment(IReadOnlyDictionary<string, string>? environment = null, string? defaultService = null)
    {
        var e = new Dictionary<string, string>(environment ?? System.Environment.GetEnvironmentVariables().Cast<System.Collections.DictionaryEntry>().ToDictionary(x => (string)x.Key, x => (string?)x.Value ?? ""), StringComparer.Ordinal);
        foreach (var (k, v) in ReadSecretFiles(e)) if (string.IsNullOrEmpty(e.GetValueOrDefault(k))) e[k] = v;
        var p = new List<string>();
        string Get(string k, string d = "") => e.TryGetValue(k, out var v) && v.Length > 0 ? v : d;

        var service = Get("PSO_SERVICE_NAME", defaultService ?? "");
        if (!ServiceName.IsMatch(service)) p.Add("PSO_SERVICE_NAME must be the kebab-case service name");
        var environmentName = Get("PSO_ENV", "development");
        var production = environmentName == "production";
        var port = Int(Get("PORT", "8080"), 0);
        if (port is < 1 or > 65535) p.Add("PORT must be a port number");
        var prefix = NormalizePrefix(Get("PSO_SERVICE_PREFIX"), p);

        var tls = new TlsSettings(NullIfEmpty(Get("PSO_TLS_CERT_FILE")), NullIfEmpty(Get("PSO_TLS_KEY_FILE")), NullIfEmpty(Get("PSO_TLS_CLIENT_CA_FILE")),
            Get("PSO_TLS_CLIENT_AUTH").ToLowerInvariant() is "require" or "required" or "need");
        if (string.IsNullOrEmpty(tls.CertFile) != string.IsNullOrEmpty(tls.KeyFile)) p.Add("PSO_TLS_CERT_FILE and PSO_TLS_KEY_FILE must be set together");
        if (tls.RequireClientCertificate && tls.ClientCaFile is null) p.Add("PSO_TLS_CLIENT_AUTH=require needs PSO_TLS_CLIENT_CA_FILE (the authority of the accepted client certificates)");

        var algs = List(Get("PSO_JWT_ALGORITHMS"));
        var jwt = new JwtSettings(Get("PSO_JWT_ISSUER"), Get("PSO_JWT_AUDIENCE"), Get("PSO_JWT_JWKS_URI"), algs.Length > 0 ? algs : ["ES256", "RS256"], NullIfEmpty(Get("PSO_JWT_JWKS_CA_FILE")),
            List(Get("PSO_JWT_JWKS_PRIVATE_HOSTS")).Select(x => x.ToLowerInvariant()).ToArray(), Get("PSO_JWT_ROLES_CLAIM", "roles"), Int(Get("PSO_JWT_CLOCK_SKEW_SECONDS"), 30));
        if (jwt.Configured)
        {
            foreach (var (k, v) in new[] { ("PSO_JWT_ISSUER", jwt.Issuer), ("PSO_JWT_AUDIENCE", jwt.Audience), ("PSO_JWT_JWKS_URI", jwt.JwksUri) }) if (v.Length == 0) p.Add($"{k} is required when JWT validation is configured");
            foreach (var a in jwt.Algorithms) if (!Asymmetric.Contains(a)) p.Add($"PSO_JWT_ALGORITHMS: \"{a}\" is not allowed (asymmetric only: {string.Join(", ", Asymmetric.Order())})");
            if (jwt.JwksUri.Length > 0 && JwksProblem(jwt.JwksUri) is string why) p.Add($"PSO_JWT_JWKS_URI: {why}");
            foreach (var h in jwt.PrivateHosts) if (!HostPort.IsMatch(h)) p.Add($"PSO_JWT_JWKS_PRIVATE_HOSTS: \"{h}\" is not host:port (the port is required; no wildcards, schemes or paths)");
            if (jwt.ClockSkewSeconds is < 0 or > 300) p.Add("PSO_JWT_CLOCK_SKEW_SECONDS must be between 0 and 300");
        }
        else if (production) p.Add("PSO_JWT_ISSUER, PSO_JWT_AUDIENCE and PSO_JWT_JWKS_URI must be configured in production");

        var db = new DatabaseSettings(Get("PSO_DB_HOST", "localhost"), Int(Get("PSO_DB_PORT"), 5432), Get("PSO_DB_NAME", service.Replace('-', '_')), Get("PSO_DB_USER"),
            Get("PSO_DB_PASSWORD", Get("DB_PASSWORD")), Get("PSO_DB_SSLMODE", "prefer"), Int(Get("PSO_DB_POOL_SIZE"), 10));

        var modeRaw = Get("PSO_DISPATCH_TRUST_MODE", "off").ToLowerInvariant();
        var mode = modeRaw switch { "off" => TrustMode.Off, "permissive" => TrustMode.Permissive, "required" => TrustMode.Required, _ => (TrustMode?)null };
        if (mode is null) { p.Add("PSO_DISPATCH_TRUST_MODE must be one of off, permissive, required"); mode = TrustMode.Off; }
        var trust = DispatchTrust.Load(e, service.Length > 0 ? service : "service", mode.Value, p);
        var dispatchEnabled = Bool(Get("PSO_DISPATCH_ENABLED"), false);
        var provider = Get("PSO_DISPATCH_PROVIDER", dispatchEnabled ? "" : "memory").ToLowerInvariant();
        var redisUrl = Get("PSO_DISPATCH_REDIS_URL", Get("REDIS_URL"));
        var dispatch = new DispatchSettings(dispatchEnabled, provider, redisUrl, Get("PSO_DISPATCH_RABBITMQ_URL", Get("RABBITMQ_URL")), List(Get("PSO_DISPATCH_KAFKA_BROKERS", Get("KAFKA_BROKERS"))),
            Bool(Get("PSO_DISPATCH_KAFKA_SSL"), false), "pso.", Int(Get("PSO_DISPATCH_CONCURRENCY"), 1), 10, Int(Get("PSO_DISPATCH_RETRY_MAX_ATTEMPTS"), 3), Int(Get("PSO_DISPATCH_RETRY_INITIAL_DELAY_MS"), 1000), 30_000, 2.0,
            true, 1_048_576, Get("PSO_DISPATCH_IDEMPOTENCY_STORE", provider == "redis" ? "redis" : "memory").ToLowerInvariant(), Get("PSO_DISPATCH_IDEMPOTENCY_REDIS_URL", redisUrl),
            24L * 3600_000, 30_000, 10_000, Bool(Get("PSO_DISPATCH_OUTBOX_ENABLED"), false), 50, 20, 1000, trust);
        var retryMode = Get("PSO_DISPATCH_RETRY_MODE", DispatchRetry.Inline).Trim().ToLowerInvariant();
        var retryDelays = List(Get("PSO_DISPATCH_RETRY_DELAYS"));
        var retryProblems = DispatchRetry.Validate(retryMode, retryDelays, Math.Max(1, dispatch.MaxAttempts), dispatch.InitialDelayMs, dispatch.MaxDelayMs, dispatch.Multiplier,
            "PSO_DISPATCH_RETRY_MODE", "PSO_DISPATCH_RETRY_DELAYS");
        if (dispatch.Enabled) p.AddRange(retryProblems);
        if (retryProblems.Count == 0)
            dispatch = dispatch with { RetryMode = retryMode, RetryDelays = [.. retryDelays.Select(d => TimeSpan.FromMilliseconds(DispatchRetry.ParseDuration(d)!.Value))] };
        var backlogProblems = new List<string>();
        dispatch = dispatch with { Backlog = BacklogSettings.Load(k => Get(k), backlogProblems) };
        if (dispatch.Enabled) p.AddRange(backlogProblems);
        if (dispatch.Enabled)
        {
            // the rule of the Node and Spring runtimes: in production an unauthenticated Dispatch is refused unless it is declared
            if (production && mode == TrustMode.Off && !string.Equals(Get("PSO_DISPATCH_ALLOW_UNAUTHENTICATED"), "true", StringComparison.Ordinal))
                p.Add("production requires publisher authentication: set PSO_DISPATCH_TRUST_MODE to \"required\" (or \"permissive\" while migrating) with PSO_DISPATCH_SIGNING_KEY on publishers and PSO_DISPATCH_TRUST_KEY_<SERVICE> on consumers. To keep a legacy installation running unauthenticated, set PSO_DISPATCH_ALLOW_UNAUTHENTICATED=true (insecure)");
            if (provider is not ("redis" or "rabbitmq" or "kafka" or "memory")) p.Add("PSO_DISPATCH_PROVIDER must be one of redis, rabbitmq, kafka, memory when PSO_DISPATCH_ENABLED=true");
            if (provider == "memory" && production) p.Add("PSO_DISPATCH_PROVIDER=memory is a test transport: it is refused in production");
            if (provider == "redis" && dispatch.RedisUrl.Length == 0) p.Add("PSO_DISPATCH_REDIS_URL (or REDIS_URL) is required for the redis provider");
            if (provider == "rabbitmq" && dispatch.RabbitMqUrl.Length == 0) p.Add("PSO_DISPATCH_RABBITMQ_URL (or RABBITMQ_URL) is required for the rabbitmq provider");
            if (provider == "kafka" && dispatch.KafkaBrokers.Length == 0) p.Add("PSO_DISPATCH_KAFKA_BROKERS (or KAFKA_BROKERS) is required for the kafka provider");
            if (dispatch.IdempotencyStore is not ("memory" or "redis" or "database")) p.Add("PSO_DISPATCH_IDEMPOTENCY_STORE must be memory, redis or database");
            if (dispatch.IdempotencyStore == "memory" && production) p.Add("PSO_DISPATCH_IDEMPOTENCY_STORE=memory forgets processed events on restart: use redis or database in production");
        }

        var upstreams = new Dictionary<string, Upstream>(StringComparer.Ordinal);
        foreach (var (k, v) in e)
        {
            var m = UpstreamVar.Match(k);
            if (!m.Success || string.IsNullOrEmpty(v)) continue;
            var key = m.Groups[1].Value;
            if (key.EndsWith("_TLS", StringComparison.Ordinal) || key.EndsWith("_PREFIX", StringComparison.Ordinal) || key.EndsWith("_TLS_CA_FILE", StringComparison.Ordinal)
                || key.EndsWith("_TLS_CERT_FILE", StringComparison.Ordinal) || key.EndsWith("_TLS_KEY_FILE", StringComparison.Ordinal)
                || Pso.Http.ServiceCredentialSettings.UpstreamSuffixes.Any(s => key.EndsWith(s, StringComparison.Ordinal))
                || Pso.Http.UpstreamResilience.UpstreamSuffixes.Any(s => key.EndsWith(s, StringComparison.Ordinal))) continue;
            var hp = Regex.Match(v.Trim(), "^([A-Za-z0-9.-]+):(\\d{1,5})\\z");
            if (!hp.Success) { p.Add($"{k} must be host:port"); continue; }
            var tlsOn = Bool(Get($"PSO_UPSTREAM_{key}_TLS"), true);
            if (!tlsOn && production) p.Add($"PSO_UPSTREAM_{key}_TLS=false is refused in production (service traffic is always TLS)");
            var name = key.ToLowerInvariant().Replace('_', '-');
            upstreams[name] = new Upstream(name, hp.Groups[1].Value, int.Parse(hp.Groups[2].Value), tlsOn, NullIfEmpty(Get($"PSO_UPSTREAM_{key}_TLS_CA_FILE")),
                NullIfEmpty(Get($"PSO_UPSTREAM_{key}_TLS_CERT_FILE")), NullIfEmpty(Get($"PSO_UPSTREAM_{key}_TLS_KEY_FILE")), NormalizePrefix(Get($"PSO_UPSTREAM_{key}_PREFIX"), p, $"PSO_UPSTREAM_{key}_PREFIX"))
                { Resilience = Pso.Http.UpstreamResilience.Load(key, x => Get(x), p) };
        }
        var rl = new RateLimitSettings(Bool(Get("PSO_RATE_LIMIT_ENABLED"), true), Int(Get("PSO_RATE_LIMIT_LIMIT"), 600), Int(Get("PSO_RATE_LIMIT_WINDOW_SECONDS"), 60), Int(Get("PSO_RATE_LIMIT_BURST"), 100), List(Get("PSO_RATE_LIMIT_TRUSTED_PROXIES")));
        var logFormat = Get("PSO_LOG_FORMAT", "json").ToLowerInvariant();
        if (logFormat is not ("json" or "text")) p.Add("PSO_LOG_FORMAT must be json or text");
        var cors = List(Get("PSO_CORS_ALLOWED_ORIGINS"));
        if (cors.Contains("*")) p.Add("PSO_CORS_ALLOWED_ORIGINS: a wildcard is not accepted; list the origins");
        var tracing = Pso.Observability.TracingSettings.Load(e, service, production, p);
        var tokenChecks = Pso.Security.TokenCheckSettings.Load(k => Get(k), production, jwt.Configured, HostPort, p);
        var serviceCredentials = Pso.Http.ServiceCredentialSettings.Load(k => Get(k), e.Keys, upstreams, production, HostPort, p);
        if (p.Count > 0) throw new PsoConfigurationException(p, dispatch.Enabled && retryProblems.Count == p.Count ? "PSO_DISPATCH_RETRY" : "PSO_CONFIG_INVALID");
        return new PsoSettings(service, environmentName, Get("HOST", "0.0.0.0"), port, prefix, tls, jwt, db, dispatch, upstreams, rl, Get("PSO_LOG_LEVEL", "info").ToLowerInvariant(), logFormat,
            Get("PSO_CORRELATION_HEADER", "X-Correlation-ID"), long.TryParse(Get("PSO_HTTP_MAX_BODY_BYTES"), out var mb) ? mb : 1_048_576, cors) { Tracing = tracing, TokenChecks = tokenChecks, ServiceCredentials = serviceCredentials };
    }

    private static string? NullIfEmpty(string v) => v.Length == 0 ? null : v;
}
