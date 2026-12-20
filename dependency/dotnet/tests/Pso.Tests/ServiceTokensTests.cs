using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;
using Pso.Http;
using Xunit;

namespace Pso.Tests;

/// <summary>A real HTTP server on 127.0.0.1 (Kestrel) recording every request: the token endpoint or the upstream of the tests.</summary>
internal sealed class RecordingServer : IAsyncDisposable
{
    public sealed record Seen(string Method, string Path, string? ContentType, string? Accept, string? Authorization, Dictionary<string, string> Form);
    private readonly WebApplication _app;
    private readonly List<Seen> _seen = [];
    public Func<Dictionary<string, string>, Task<(int Status, string Body)>> Respond { get; set; } = _ => Task.FromResult((200, "{\"ok\":true}"));
    public string Url { get; private set; } = "";
    public int Port => new Uri(Url).Port;
    public int Calls { get { lock (_seen) return _seen.Count; } }
    public Seen Last { get { lock (_seen) return _seen[^1]; } }
    public List<Seen> All { get { lock (_seen) return [.. _seen]; } }

    public RecordingServer()
    {
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.Logging.ClearProviders();
        b.WebHost.UseKestrel().UseUrls("http://127.0.0.1:0");
        _app = b.Build();
        _app.Run(async ctx =>
        {
            var form = new Dictionary<string, string>(StringComparer.Ordinal);
            if (ctx.Request.HasFormContentType) foreach (var (k, v) in await ctx.Request.ReadFormAsync()) form[k] = v.ToString();
            lock (_seen) _seen.Add(new Seen(ctx.Request.Method, ctx.Request.Path, ctx.Request.ContentType, ctx.Request.Headers.Accept.ToString(), ctx.Request.Headers.Authorization.ToString(), form));
            var (status, body) = await Respond(form);
            ctx.Response.StatusCode = status;
            if (status is >= 300 and < 400) ctx.Response.Headers.Location = "http://127.0.0.1:1/elsewhere";
            ctx.Response.ContentType = "application/json";
            await ctx.Response.WriteAsync(body);
        });
    }

    public async Task<RecordingServer> StartAsync()
    {
        await _app.StartAsync();
        Url = _app.Urls.First().TrimEnd('/');
        return this;
    }

    public async ValueTask DisposeAsync() { await _app.StopAsync(); await _app.DisposeAsync(); }
}

/// <summary>Keeps every log line, to prove which failures are logged and that no secret or token ever is.</summary>
internal sealed class CapturingLogger : ILoggerProvider, ILogger
{
    private readonly List<(LogLevel Level, string Text)> _lines = [];
    public List<(LogLevel Level, string Text)> Lines { get { lock (_lines) return [.. _lines]; } }
    public ILogger CreateLogger(string categoryName) => this;
    public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
    public bool IsEnabled(LogLevel logLevel) => true;
    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        var text = formatter(state, exception) + (exception is null ? "" : " | " + exception);
        lock (_lines) _lines.Add((logLevel, text));
    }
    public void Dispose() { }
}

public sealed class ServiceTokensTests
{
    private const string Secret = "s3cr:t &x+never-shown";
    private const string ClientId = "orders service";
    private static readonly DateTimeOffset T0 = DateTimeOffset.FromUnixTimeSeconds(1_766_200_000);

    private static string Issued(string token, int? expiresIn = 3600, string type = "Bearer") =>
        JsonSerializer.Serialize(expiresIn is null ? new Dictionary<string, object> { ["access_token"] = token, ["token_type"] = type }
            : new Dictionary<string, object> { ["access_token"] = token, ["token_type"] = type, ["expires_in"] = expiresIn });

    private static string Jwt(object claims) => "eyJhbGciOiJFUzI1NiJ9." + Base64UrlEncoder.Encode(JsonSerializer.Serialize(claims)) + ".c2ln";

    private static Dictionary<string, string> Env(Dictionary<string, string> extra)
    {
        var env = new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders" };
        foreach (var (k, v) in extra) env[k] = v;
        return env;
    }

    /// <summary>An upstream "users-service" on the loopback upstream server, with the given policy, and the token endpoint.</summary>
    private static Dictionary<string, string> UpstreamEnv(RecordingServer upstream, string tokenUri, string auth, Dictionary<string, string>? extra = null)
    {
        var env = Env(new()
        {
            ["PSO_UPSTREAM_USERS_SERVICE"] = $"127.0.0.1:{upstream.Port}", ["PSO_UPSTREAM_USERS_SERVICE_TLS"] = "false", ["PSO_UPSTREAM_USERS_SERVICE_AUTH"] = auth,
            ["PSO_OAUTH_TOKEN_URI"] = tokenUri, ["PSO_OAUTH_CLIENT_ID"] = ClientId, ["PSO_OAUTH_CLIENT_SECRET"] = Secret,
        });
        foreach (var (k, v) in extra ?? []) env[k] = v;
        return env;
    }

    private static (IPsoServiceClient Client, ServiceProvider Services) Client(PsoSettings s, CapturingLogger log)
    {
        var services = new ServiceCollection();
        services.AddLogging(l => l.AddProvider(log));
        services.AddSingleton(Options.Create(s));
        PsoServiceClient.Register(services, s);
        PsoServiceTokens.Register(services, s);
        var sp = services.BuildServiceProvider();
        return (sp.GetRequiredService<IPsoServiceClient>(), sp);
    }

    private static ServiceCredentialSettings Cfg(string tokenUri, int timeoutMs = 3000, int skew = 30, int max = 1000, bool basic = true) =>
        new(new Uri(tokenUri), ClientId, Secret, basic, timeoutMs, skew, max, null, []);

    private static PsoConfigurationException Refused(Dictionary<string, string> env) => Assert.Throws<PsoConfigurationException>(() => PsoSettings.FromEnvironment(env));

    private static void AssertNoSecrets(CapturingLogger log, params string[] secrets)
    {
        foreach (var (_, text) in log.Lines)
            foreach (var s in secrets.Append(Secret).Append(Convert.ToBase64String(Encoding.UTF8.GetBytes($"{WebUtility.UrlEncode(ClientId)}:{WebUtility.UrlEncode(Secret)}"))))
                Assert.DoesNotContain(s, text);
    }

    // client credentials end to end: obtained once, cached, attached; the request shape and the Basic client authentication

    [Fact]
    public async Task ClientCredentialsTokenIsObtainedCachedAndAttached()
    {
        await using var idp = await new RecordingServer().StartAsync();
        await using var upstream = await new RecordingServer().StartAsync();
        idp.Respond = _ => Task.FromResult((200, Issued("svc-token-1")));
        var s = PsoSettings.FromEnvironment(UpstreamEnv(upstream, idp.Url + "/oauth2/token", "client-credentials", new()
        {
            ["PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE"] = "users:read  users:write", ["PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE"] = "users api",
            ["PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE"] = "https://users.internal/api",
        }));
        Assert.Equal(["users-service"], s.Upstreams.Keys); // the _AUTH* variables are not upstreams
        Assert.Equal(new UpstreamAuth(ServiceAuthMode.ClientCredentials, "users:read users:write", "users api", "https://users.internal/api"), s.Upstreams["users-service"].Auth);
        Assert.DoesNotContain(Secret, s.ToString());
        Assert.Contains("ClientSecret = (set)", s.ServiceCredentials!.ToString());

        var log = new CapturingLogger();
        var (client, sp) = Client(s, log);
        await using var _ = sp;
        Assert.True((await client.GetAsync<JsonElement>("users-service", "/users/1")).GetProperty("ok").GetBoolean());
        await client.PostAsync<JsonElement>("users-service", "/users", new { name = "ana" });
        Assert.Equal(1, idp.Calls); // the second call is served from the cache
        Assert.Equal(2, upstream.Calls);
        Assert.All(upstream.All, r => Assert.Equal("Bearer svc-token-1", r.Authorization));

        var t = idp.Last;
        Assert.Equal("POST", t.Method);
        Assert.Equal("/oauth2/token", t.Path);
        Assert.StartsWith("application/x-www-form-urlencoded", t.ContentType);
        Assert.Contains("application/json", t.Accept);
        Assert.Equal(new Dictionary<string, string> { ["grant_type"] = "client_credentials", ["scope"] = "users:read users:write", ["audience"] = "users api", ["resource"] = "https://users.internal/api" }, t.Form);
        Assert.StartsWith("Basic ", t.Authorization);
        var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(t.Authorization![6..]));
        Assert.Equal("orders+service:s3cr%3At+%26x%2Bnever-shown", decoded); // RFC 6749 §2.3.1: each part form-urlencoded, space as +
        var parts = decoded.Split(':');
        Assert.Equal(ClientId, WebUtility.UrlDecode(parts[0]));
        Assert.Equal(Secret, WebUtility.UrlDecode(parts[1]));
        AssertNoSecrets(log, "svc-token-1");
    }

    [Fact]
    public async Task TheCallersTokenIsNeverSentToAClientCredentialsUpstream()
    {
        await using var idp = await new RecordingServer().StartAsync();
        await using var upstream = await new RecordingServer().StartAsync();
        idp.Respond = _ => Task.FromResult((200, Issued("svc-token")));
        var log = new CapturingLogger();
        var (client, sp) = Client(PsoSettings.FromEnvironment(UpstreamEnv(upstream, idp.Url + "/token", "client-credentials")), log);
        await using var _ = sp;
        var ex = await Assert.ThrowsAsync<PsoUpstreamException>(() => client.SendAsync("users-service", new HttpRequestMessage(HttpMethod.Get, "/users/1"), "caller-token"));
        Assert.Equal("upstream_policy", ex.Kind);
        Assert.Equal(0, idp.Calls);
        Assert.Equal(0, upstream.Calls);
        AssertNoSecrets(log, "caller-token");
    }

    [Fact]
    public async Task UpstreamsWithoutAuthBehaveAsBefore()
    {
        await using var upstream = await new RecordingServer().StartAsync();
        var s = PsoSettings.FromEnvironment(Env(new() { ["PSO_UPSTREAM_USERS_SERVICE"] = $"127.0.0.1:{upstream.Port}", ["PSO_UPSTREAM_USERS_SERVICE_TLS"] = "false", ["PSO_UPSTREAM_USERS_SERVICE_AUTH"] = "none" }));
        Assert.Null(s.ServiceCredentials);
        Assert.Null(s.Upstreams["users-service"].Auth);
        var (client, sp) = Client(s, new CapturingLogger());
        await using var _ = sp;
        using var res = await client.SendAsync("users-service", new HttpRequestMessage(HttpMethod.Get, "/x"), "caller-token");
        Assert.Equal("Bearer caller-token", upstream.Last.Authorization);
        await client.GetAsync<JsonElement>("users-service", "/y");
        Assert.Equal("", upstream.Last.Authorization);
    }

    // token exchange: the request shape, the exchanged token attached and never the caller's

    [Fact]
    public async Task TokenExchangeSendsTheSubjectAndAttachesTheExchangedToken()
    {
        await using var idp = await new RecordingServer().StartAsync();
        await using var upstream = await new RecordingServer().StartAsync();
        var n = 0;
        idp.Respond = _ => Task.FromResult((200, Issued($"exchanged-{Interlocked.Increment(ref n)}", 600, "bearer")));
        var log = new CapturingLogger();
        var (client, sp) = Client(PsoSettings.FromEnvironment(UpstreamEnv(upstream, idp.Url + "/token", "token-exchange", new()
        {
            ["PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE"] = "users:read", ["PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE"] = "users-service",
            ["PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE"] = "https://users.internal/", ["PSO_OAUTH_AUTH_METHOD"] = "client_secret_post",
        })), log);
        await using var _ = sp;
        var ana = Jwt(new { sub = "ana", exp = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeSeconds() });
        var bob = Jwt(new { sub = "bob", exp = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeSeconds() });

        using (await client.SendAsync("users-service", new HttpRequestMessage(HttpMethod.Get, "/me"), ana)) { }
        Assert.Equal("Bearer exchanged-1", upstream.Last.Authorization);
        var t = idp.Last;
        Assert.Equal("", t.Authorization); // client_secret_post: no Basic header
        Assert.Equal(new Dictionary<string, string>
        {
            ["grant_type"] = "urn:ietf:params:oauth:grant-type:token-exchange", ["subject_token"] = ana, ["subject_token_type"] = "urn:ietf:params:oauth:token-type:access_token",
            ["scope"] = "users:read", ["audience"] = "users-service", ["resource"] = "https://users.internal/", ["client_id"] = ClientId, ["client_secret"] = Secret,
        }, t.Form);

        using (await client.SendAsync("users-service", new HttpRequestMessage(HttpMethod.Get, "/me"), ana)) { }
        Assert.Equal(1, idp.Calls); // the same subject: cached
        using (await client.SendAsync("users-service", new HttpRequestMessage(HttpMethod.Get, "/me"), bob)) { }
        Assert.Equal(2, idp.Calls); // another subject: its own exchange
        Assert.Equal(bob, idp.Last.Form["subject_token"]);
        Assert.Equal("Bearer exchanged-2", upstream.Last.Authorization);
        Assert.All(upstream.All, r => Assert.DoesNotContain(r.Authorization!, new[] { "Bearer " + ana, "Bearer " + bob }));

        var refused = await Assert.ThrowsAsync<PsoUpstreamException>(() => client.GetAsync<JsonElement>("users-service", "/me"));
        Assert.Equal("upstream_policy", refused.Kind); // no caller token: nothing to exchange
        Assert.Equal(2, idp.Calls);
        Assert.Equal(3, upstream.Calls);
        AssertNoSecrets(log, ana, bob, "exchanged-1", "exchanged-2");
    }

    // cache lifetime: refresh before expiry, lifetimes within the skew, the subject's exp, the bound

    [Fact]
    public async Task ACachedTokenIsRenewedTheSkewBeforeItExpires()
    {
        await using var idp = await new RecordingServer().StartAsync();
        var n = 0;
        idp.Respond = _ => Task.FromResult((200, Issued($"t{Interlocked.Increment(ref n)}", 100)));
        var clock = new ManualClock(T0);
        using var tokens = new PsoServiceTokens(Cfg(idp.Url + "/token", skew: 30), clock);
        var cc = new UpstreamAuth(ServiceAuthMode.ClientCredentials, null, null, null);
        Assert.Equal("t1", await tokens.GetTokenAsync(cc, null));
        clock.Advance(TimeSpan.FromSeconds(69));
        Assert.Equal("t1", await tokens.GetTokenAsync(cc, null));
        Assert.Equal(1, idp.Calls);
        clock.Advance(TimeSpan.FromSeconds(2)); // 71 s: within the 30 s skew of the 100 s lifetime
        Assert.Equal("t2", await tokens.GetTokenAsync(cc, null));
        Assert.Equal(2, idp.Calls);
    }

    [Fact]
    public async Task ALifetimeWithinTheSkewServesOnlyTheCurrentCall()
    {
        await using var idp = await new RecordingServer().StartAsync();
        var n = 0;
        idp.Respond = _ => Task.FromResult((200, Issued($"t{Interlocked.Increment(ref n)}", 20)));
        using var tokens = new PsoServiceTokens(Cfg(idp.Url + "/token", skew: 30), new ManualClock(T0));
        var cc = new UpstreamAuth(ServiceAuthMode.ClientCredentials, "a", null, null);
        Assert.Equal("t1", await tokens.GetTokenAsync(cc, null));
        Assert.Equal("t2", await tokens.GetTokenAsync(cc, null));
        Assert.Equal(0, tokens.CacheCount);
    }

    [Fact]
    public async Task AnAbsentExpiresInMeansSixtySecondsAndExchangedTokensEndWithTheSubject()
    {
        await using var idp = await new RecordingServer().StartAsync();
        var n = 0;
        idp.Respond = form => Task.FromResult((200, Issued($"t{Interlocked.Increment(ref n)}", form.ContainsKey("subject_token") ? 3600 : null)));
        var clock = new ManualClock(T0);
        using var tokens = new PsoServiceTokens(Cfg(idp.Url + "/token", skew: 10), clock);
        var cc = new UpstreamAuth(ServiceAuthMode.ClientCredentials, null, null, null);
        await tokens.GetTokenAsync(cc, null);
        clock.Advance(TimeSpan.FromSeconds(49));
        await tokens.GetTokenAsync(cc, null);
        Assert.Equal(1, idp.Calls);
        clock.Advance(TimeSpan.FromSeconds(2)); // 51 s of an assumed 60 s lifetime, skew 10
        await tokens.GetTokenAsync(cc, null);
        Assert.Equal(2, idp.Calls);

        var subject = Jwt(new { sub = "ana", exp = clock.Now.ToUnixTimeSeconds() + 40 });
        var te = new UpstreamAuth(ServiceAuthMode.TokenExchange, null, "users", null);
        await tokens.GetTokenAsync(te, subject);
        clock.Advance(TimeSpan.FromSeconds(29));
        await tokens.GetTokenAsync(te, subject);
        Assert.Equal(3, idp.Calls);
        clock.Advance(TimeSpan.FromSeconds(2)); // 31 s: the subject expires at 40 s, skew 10 (the issued 3600 s does not extend it)
        await tokens.GetTokenAsync(te, subject);
        Assert.Equal(4, idp.Calls);
    }

    [Fact]
    public async Task TheCacheIsBounded()
    {
        await using var idp = await new RecordingServer().StartAsync();
        idp.Respond = _ => Task.FromResult((200, Issued("t")));
        using var tokens = new PsoServiceTokens(Cfg(idp.Url + "/token", max: 2), new ManualClock(T0));
        foreach (var a in new[] { "a", "b", "c" }) await tokens.GetTokenAsync(new UpstreamAuth(ServiceAuthMode.ClientCredentials, a, null, null), null);
        Assert.Equal(2, tokens.CacheCount);
        await tokens.GetTokenAsync(new UpstreamAuth(ServiceAuthMode.ClientCredentials, "a", null, null), null); // the oldest was evicted
        Assert.Equal(4, idp.Calls);
    }

    [Fact]
    public async Task ConcurrentCallsShareOneRequest()
    {
        await using var idp = await new RecordingServer().StartAsync();
        idp.Respond = async _ => { await Task.Delay(300); return (200, Issued("shared")); };
        using var tokens = new PsoServiceTokens(Cfg(idp.Url + "/token"));
        var cc = new UpstreamAuth(ServiceAuthMode.ClientCredentials, null, null, null);
        var all = await Task.WhenAll(Enumerable.Range(0, 20).Select(_ => Task.Run(() => tokens.GetTokenAsync(cc, null))));
        Assert.All(all, t => Assert.Equal("shared", t));
        Assert.Equal(1, idp.Calls);
    }

    // failures: upstream_unavailable before anything is sent, one warning with the code, never cached

    [Fact]
    public async Task AnEndpointFailureIsUpstreamUnavailableAndNothingIsSent()
    {
        await using var idp = await new RecordingServer().StartAsync();
        await using var upstream = await new RecordingServer().StartAsync();
        idp.Respond = _ => Task.FromResult((500, "{\"error\":\"temporarily_unavailable\",\"error_description\":\"db down near secret-detail\"}"));
        var log = new CapturingLogger();
        var (client, sp) = Client(PsoSettings.FromEnvironment(UpstreamEnv(upstream, idp.Url + "/token", "client-credentials")), log);
        await using var _ = sp;
        var ex = await Assert.ThrowsAsync<PsoUpstreamException>(() => client.GetAsync<JsonElement>("users-service", "/users/1"));
        Assert.Equal("upstream_unavailable", ex.Kind);
        Assert.Equal("status_500", Assert.IsType<PsoServiceTokenException>(ex.InnerException).Code);
        Assert.Equal(0, upstream.Calls);
        var warning = Assert.Single(log.Lines, l => l.Level == LogLevel.Warning);
        Assert.Contains("users-service", warning.Text);
        Assert.Contains("status_500", warning.Text);
        Assert.Contains("temporarily_unavailable", warning.Text);
        Assert.DoesNotContain("secret-detail", string.Join("\n", log.Lines.Select(l => l.Text)));

        idp.Respond = _ => Task.FromResult((200, Issued("recovered")));
        await client.GetAsync<JsonElement>("users-service", "/users/1"); // the failure was not cached
        Assert.Equal(2, idp.Calls);
        Assert.Equal("Bearer recovered", upstream.Last.Authorization);
        AssertNoSecrets(log, "recovered");
    }

    [Fact]
    public async Task AnUnreachableEndpointIsUpstreamUnavailable()
    {
        await using var upstream = await new RecordingServer().StartAsync();
        var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        var closedPort = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();
        var (client, sp) = Client(PsoSettings.FromEnvironment(UpstreamEnv(upstream, $"http://127.0.0.1:{closedPort}/token", "client-credentials")), new CapturingLogger());
        await using var _ = sp;
        var ex = await Assert.ThrowsAsync<PsoUpstreamException>(() => client.GetAsync<JsonElement>("users-service", "/users/1"));
        Assert.Equal("upstream_unavailable", ex.Kind);
        Assert.Equal("network", Assert.IsType<PsoServiceTokenException>(ex.InnerException).Code);
        Assert.Equal(0, upstream.Calls);
    }

    [Theory]
    [InlineData(200, "{\"access_token\":\"x\",\"token_type\":\"N_A\",\"expires_in\":60}", "token_type")]
    [InlineData(200, "{\"access_token\":\"x\",\"expires_in\":60}", "token_type")]
    [InlineData(200, "{\"token_type\":\"Bearer\"}", "invalid_response")]
    [InlineData(200, "{\"access_token\":\"has space\",\"token_type\":\"Bearer\"}", "invalid_response")]
    [InlineData(200, "{\"access_token\":\"x\",\"token_type\":\"Bearer\",\"expires_in\":0}", "invalid_response")]
    [InlineData(200, "{\"access_token\":\"x\",\"token_type\":\"Bearer\",\"expires_in\":\"60\"}", "invalid_response")]
    [InlineData(200, "[1]", "invalid_response")]
    [InlineData(200, "not json", "invalid_response")]
    [InlineData(302, "{}", "redirect")]
    [InlineData(401, "{\"error\":\"invalid_client\"}", "status_401")]
    public async Task InvalidResponsesAreFailures(int status, string body, string code)
    {
        await using var idp = await new RecordingServer().StartAsync();
        idp.Respond = _ => Task.FromResult((status, body));
        using var tokens = new PsoServiceTokens(Cfg(idp.Url + "/token"));
        var ex = await Assert.ThrowsAsync<PsoServiceTokenException>(() => tokens.GetTokenAsync(new UpstreamAuth(ServiceAuthMode.ClientCredentials, null, null, null), null));
        Assert.Equal(code, ex.Code);
        if (status == 401) Assert.Equal("invalid_client", ex.OAuthError);
        Assert.Equal(0, tokens.CacheCount);
    }

    [Fact]
    public async Task OversizedAndSlowResponsesAreFailures()
    {
        await using var idp = await new RecordingServer().StartAsync();
        idp.Respond = _ => Task.FromResult((200, "{\"access_token\":\"" + new string('a', 70_000) + "\",\"token_type\":\"Bearer\"}"));
        using var tokens = new PsoServiceTokens(Cfg(idp.Url + "/token", timeoutMs: 300));
        var cc = new UpstreamAuth(ServiceAuthMode.ClientCredentials, null, null, null);
        Assert.Equal("too_large", (await Assert.ThrowsAsync<PsoServiceTokenException>(() => tokens.GetTokenAsync(cc, null))).Code);
        idp.Respond = async _ => { await Task.Delay(2000); return (200, Issued("late")); };
        Assert.Equal("timeout", (await Assert.ThrowsAsync<PsoServiceTokenException>(() => tokens.GetTokenAsync(cc, null))).Code);
    }

    // start-up validation: every problem collected, no secret in a message

    [Fact]
    public void RefusedConfigurations()
    {
        var up = new Dictionary<string, string> { ["PSO_UPSTREAM_USERS_SERVICE"] = "users:8443", ["PSO_UPSTREAM_USERS_SERVICE_AUTH"] = "client-credentials", ["PSO_OAUTH_CLIENT_ID"] = "orders" };
        Dictionary<string, string> With(Dictionary<string, string> extra)
        {
            var env = Env(up);
            foreach (var (k, v) in extra) env[k] = v;
            return env;
        }
        string Problems(Dictionary<string, string> extra) => string.Join("\n", Refused(With(extra)).Problems);

        Assert.Contains("PSO_UPSTREAM_USERS_SERVICE uses service credentials but PSO_OAUTH_TOKEN_URI is not configured", Problems(new() { ["PSO_OAUTH_CLIENT_SECRET"] = Secret }));
        Assert.Contains("credentials in the URL are not allowed (use the client id and the client secret)",
            Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://orders:pw@idp.example/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret }));
        Assert.Contains("a fragment is not allowed", Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token#x", ["PSO_OAUTH_CLIENT_SECRET"] = Secret }));
        Assert.Contains("the token endpoint must use https", Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "http://idp.example/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret }));
        var production = Problems(new()
        {
            ["PSO_ENV"] = "production", ["PSO_OAUTH_TOKEN_URI"] = "http://127.0.0.1:9000/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret,
            ["PSO_JWT_ISSUER"] = "https://idp.test", ["PSO_JWT_AUDIENCE"] = "pso-api", ["PSO_JWT_JWKS_URI"] = "https://idp.test/jwks",
        });
        Assert.Contains("PSO_OAUTH_TOKEN_URI: http to loopback is a development-only exception and is disabled in production", production);
        Assert.Contains("PSO_OAUTH_CLIENT_SECRET or PSO_OAUTH_CLIENT_SECRET_FILE is required", Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token" }));
        Assert.Contains("are exclusive", Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret, ["PSO_OAUTH_CLIENT_SECRET_FILE"] = "/run/secrets/x" }));
        Assert.Contains("PSO_OAUTH_CLIENT_ID is required", string.Join("\n", Refused(Env(new()
        {
            ["PSO_UPSTREAM_USERS_SERVICE"] = "users:8443", ["PSO_UPSTREAM_USERS_SERVICE_AUTH"] = "token-exchange", ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret,
        })).Problems));
        Assert.Contains("blocked address", Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://169.254.169.254/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret }));
        Assert.Contains("blocked address", Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://10.0.0.5:8443/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret, ["PSO_OAUTH_PRIVATE_HOSTS"] = "10.0.0.5:9999" }));
        Assert.Contains("is not host:port", Problems(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret, ["PSO_OAUTH_PRIVATE_HOSTS"] = "10.0.0.5" }));
        var bad = Problems(new()
        {
            ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token", ["PSO_OAUTH_CLIENT_SECRET"] = Secret, ["PSO_OAUTH_AUTH_METHOD"] = "private_key_jwt", ["PSO_OAUTH_TIMEOUT_MS"] = "50",
            ["PSO_OAUTH_REFRESH_SKEW_SECONDS"] = "1.5", ["PSO_OAUTH_CACHE_MAX_ENTRIES"] = "0", ["PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE"] = "read \"quoted\"",
            ["PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE"] = "https://users/#frag", ["PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE"] = "a\u0001b",
            ["PSO_UPSTREAM_BILLING"] = "billing:8443", ["PSO_UPSTREAM_BILLING_AUTH"] = "mtls", ["PSO_UPSTREAM_STOCK"] = "stock:8443", ["PSO_UPSTREAM_STOCK_AUTH_SCOPE"] = "read",
            ["PSO_UPSTREAM_LEDGER"] = "ledger.internal:8080", ["PSO_UPSTREAM_LEDGER_TLS"] = "false", ["PSO_UPSTREAM_LEDGER_AUTH"] = "client-credentials",
            ["PSO_UPSTREAM_GHOST_AUTH"] = "client-credentials",
        });
        foreach (var expected in new[]
        {
            "PSO_OAUTH_AUTH_METHOD must be client_secret_basic or client_secret_post", "PSO_OAUTH_TIMEOUT_MS must be a whole number between 100 and 30000",
            "PSO_OAUTH_REFRESH_SKEW_SECONDS must be a whole number between 0 and 300", "PSO_OAUTH_CACHE_MAX_ENTRIES must be a whole number between 1 and 100000",
            "PSO_UPSTREAM_USERS_SERVICE_AUTH_SCOPE:", "PSO_UPSTREAM_USERS_SERVICE_AUTH_RESOURCE must be an absolute URI without a fragment", "PSO_UPSTREAM_USERS_SERVICE_AUTH_AUDIENCE must",
            "PSO_UPSTREAM_BILLING_AUTH must be none, client-credentials or token-exchange", "PSO_UPSTREAM_STOCK_AUTH_SCOPE has no effect without PSO_UPSTREAM_STOCK_AUTH",
            "PSO_UPSTREAM_LEDGER_AUTH: the upstream is reached in plain http on a non-loopback host", "PSO_UPSTREAM_GHOST_AUTH: there is no upstream PSO_UPSTREAM_GHOST",
        }) Assert.Contains(expected, bad);
        Assert.DoesNotContain(Secret, bad);
    }

    [Fact]
    public void TheSecretFileIsReadAndChecked()
    {
        var dir = Directory.CreateTempSubdirectory("pso-oauth").FullName;
        var file = Path.Combine(dir, "client-secret");
        File.WriteAllText(file, "  " + Secret + "\n");
        var env = Env(new()
        {
            ["PSO_UPSTREAM_USERS_SERVICE"] = "users:8443", ["PSO_UPSTREAM_USERS_SERVICE_AUTH"] = "client-credentials", ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token",
            ["PSO_OAUTH_CLIENT_ID"] = "orders", ["PSO_OAUTH_CLIENT_SECRET_FILE"] = file,
        });
        var s = PsoSettings.FromEnvironment(env).ServiceCredentials!;
        Assert.Equal(Secret, s.ClientSecret);
        Assert.Equal((3000, 30, 1000, true), (s.TimeoutMs, s.RefreshSkewSeconds, s.CacheMaxEntries, s.ClientSecretBasic));
        Assert.DoesNotContain(Secret, s.ToString());

        File.WriteAllText(file, "   \n");
        Assert.Contains("is empty", string.Join("\n", Refused(env).Problems));
        File.WriteAllText(file, new string('x', 5000));
        Assert.Contains("larger than 4096 bytes", string.Join("\n", Refused(env).Problems));
        env["PSO_OAUTH_CLIENT_SECRET_FILE"] = dir;
        Assert.Contains("is not a regular file", string.Join("\n", Refused(env).Problems));
        env["PSO_OAUTH_CLIENT_SECRET_FILE"] = Path.Combine(dir, "missing");
        Assert.Contains("does not exist", string.Join("\n", Refused(env).Problems));
        env["PSO_OAUTH_CLIENT_SECRET_FILE"] = file;
        File.WriteAllText(file, Secret);
        var keyFile = Path.Combine(dir, "ca.pem");
        File.WriteAllText(keyFile, "-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n");
        env["PSO_OAUTH_CA_FILE"] = keyFile;
        Assert.Contains("holds a private key", string.Join("\n", Refused(env).Problems));
        File.WriteAllText(keyFile, "nothing here");
        Assert.Contains("contains no certificate", string.Join("\n", Refused(env).Problems));
    }

    [Fact]
    public void TheTokenUriAloneEnablesTheValidation()
    {
        Assert.Contains("PSO_OAUTH_CLIENT_ID is required", string.Join("\n", Refused(Env(new() { ["PSO_OAUTH_TOKEN_URI"] = "https://idp.example/token" })).Problems));
        Assert.Null(PsoSettings.FromEnvironment(Env(new() { ["PSO_OAUTH_TIMEOUT_MS"] = "5" })).ServiceCredentials); // not configured: not validated
    }
}
