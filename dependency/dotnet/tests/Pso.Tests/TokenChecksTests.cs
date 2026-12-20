using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.Tokens;
using Pso.Security;
using Pso.Testing;
using Xunit;

namespace Pso.Tests;

/// <summary>A clock the tests move by hand.</summary>
internal sealed class ManualClock(DateTimeOffset start) : TimeProvider
{
    public DateTimeOffset Now { get; set; } = start;
    public override DateTimeOffset GetUtcNow() => Now;
    public void Advance(TimeSpan d) => Now += d;
}

/// <summary>A real HTTP introspection endpoint on 127.0.0.1 (Kestrel), recording every request it receives.</summary>
internal sealed class IntrospectionServer : IAsyncDisposable
{
    public sealed record Seen(string Method, string? ContentType, string? Accept, string? Authorization, Dictionary<string, string> Form);
    private readonly WebApplication _app;
    private readonly List<Seen> _seen = [];
    public Func<Dictionary<string, string>, Task<(int Status, string Body)>> Respond { get; set; } = _ => Task.FromResult((200, "{\"active\":true}"));
    public string Uri { get; private set; } = "";
    public int Calls { get { lock (_seen) return _seen.Count; } }
    public Seen Last { get { lock (_seen) return _seen[^1]; } }

    public IntrospectionServer()
    {
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.Logging.ClearProviders();
        b.WebHost.UseKestrel().UseUrls("http://127.0.0.1:0");
        _app = b.Build();
        _app.Run(async ctx =>
        {
            var form = new Dictionary<string, string>(StringComparer.Ordinal);
            if (ctx.Request.HasFormContentType) foreach (var (k, v) in await ctx.Request.ReadFormAsync()) form[k] = v.ToString();
            lock (_seen) _seen.Add(new Seen(ctx.Request.Method, ctx.Request.ContentType, ctx.Request.Headers.Accept.ToString(), ctx.Request.Headers.Authorization.ToString(), form));
            var (status, body) = await Respond(form);
            ctx.Response.StatusCode = status;
            ctx.Response.ContentType = "application/json";
            await ctx.Response.WriteAsync(body);
        });
    }

    public async Task<IntrospectionServer> StartAsync()
    {
        await _app.StartAsync();
        Uri = _app.Urls.First().TrimEnd('/') + "/oauth2/introspect";
        return this;
    }

    public async ValueTask DisposeAsync() { await _app.StopAsync(); await _app.DisposeAsync(); }
}

public sealed class TokenChecksTests
{
    private static readonly JsonNode Fixture = ConformanceTests.Load("revocation/cases.json");
    private static readonly DateTimeOffset T0 = DateTimeOffset.FromUnixTimeSeconds(1_766_200_000);
    private const string Secret = "s3cr:t&x-never-shown";

    /// <summary>A compact JWT with these claims (the token checks run after the signature was verified, so they only read the payload).</summary>
    private static string Jwt(object claims) =>
        "eyJhbGciOiJFUzI1NiJ9." + Base64UrlEncoder.Encode(JsonSerializer.Serialize(claims)) + ".c2ln";

    private static string TempFile(string content)
    {
        var f = Path.Combine(Directory.CreateTempSubdirectory("pso-revocation").FullName, "revoked.json");
        File.WriteAllText(f, content);
        return f;
    }

    private static IntrospectionSettings Intro(string uri, int timeoutMs = 2000, int ttl = 60, int negative = 300, int max = 10_000, bool open = false) =>
        new(new Uri(uri), "pso-client", Secret, timeoutMs, ttl, negative, max, open, null, []);

    private static Dictionary<string, string> BaseEnv(Dictionary<string, string>? extra = null)
    {
        var env = new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "catalog", ["PSO_JWT_ISSUER"] = "https://idp.test", ["PSO_JWT_AUDIENCE"] = "pso-api", ["PSO_JWT_JWKS_URI"] = "https://idp.test/jwks",
        };
        foreach (var (k, v) in extra ?? []) env[k] = v;
        return env;
    }

    private static PsoConfigurationException Refused(Dictionary<string, string> extra, bool withJwt = true)
    {
        var env = withJwt ? BaseEnv(extra) : new Dictionary<string, string>(extra) { ["PSO_SERVICE_NAME"] = "catalog" };
        return Assert.Throws<PsoConfigurationException>(() => PsoSettings.FromEnvironment(env));
    }

    // 1. the shared contract: every case's verdict, every invalid content refused

    [Fact]
    public async Task RevocationFixtureVerdicts()
    {
        var listJson = Fixture["list"]!.ToJsonString();
        var list = RevocationList.Parse(Encoding.UTF8.GetBytes(listJson));
        using var checks = new TokenChecks(new TokenCheckSettings(TempFile(listJson), 5, null));
        foreach (var c in Fixture["cases"]!.AsArray())
        {
            var claims = c!["claims"]!.AsObject();
            var expected = (bool)c["revoked"]!;
            var iat = claims["iat"] is JsonValue v && v.GetValueKind() == JsonValueKind.Number ? v.GetValue<double>() : (double?)null;
            Assert.True(expected == list.IsRevoked((string?)claims["sub"], (string?)claims["jti"], iat), $"case \"{c["name"]}\"");
            var verdict = await checks.CheckAsync(Jwt(claims));
            Assert.True(expected == !verdict.Accepted, $"case \"{c["name"]}\" through the token checks");
        }
    }

    [Fact]
    public void RevocationFixtureInvalidContentIsRefused()
    {
        foreach (var c in Fixture["invalid"]!.AsArray())
        {
            var content = (string)c!["content"]!;
            Assert.Throws<RevocationListException>(() => RevocationList.Parse(Encoding.UTF8.GetBytes(content)));
            var e = Refused(new() { ["PSO_JWT_REVOCATION_FILE"] = TempFile(content) });
            Assert.Contains(e.Problems, x => x.StartsWith("PSO_JWT_REVOCATION_FILE:", StringComparison.Ordinal));
        }
        Assert.Throws<RevocationListException>(() => RevocationList.Parse(Encoding.UTF8.GetBytes("{\"jti\":[\"" + new string('a', 513) + "\"]}")));
        Assert.Throws<RevocationListException>(() => RevocationList.Parse(Encoding.UTF8.GetBytes("{\"subjects\":[{\"sub\":\"u\",\"issuedBefore\":\"2025-12-20T00:00:00\"}]}")));
        Assert.Throws<RevocationListException>(() => RevocationList.Parse(Encoding.UTF8.GetBytes("{\"subjects\":[{\"sub\":\"u\",\"issuedBefore\":1.5}]}")));
        Assert.Contains(Refused(new() { ["PSO_JWT_REVOCATION_FILE"] = "/nonexistent/revoked.json" }).Problems, x => x.Contains("does not exist"));
        Assert.Equal(0, RevocationList.Parse("{}"u8).Count);
    }

    // 2. reload: a new list applies after the interval; an invalid replacement keeps the last good list

    [Fact]
    public async Task RevocationReloadKeepsTheLastGoodList()
    {
        var clock = new ManualClock(T0);
        var file = TempFile("{\"jti\":[]}");
        using var checks = new TokenChecks(new TokenCheckSettings(file, 5, null), clock);
        var token = Jwt(new { sub = "user-1", jti = "t-1", iat = 1766000000 });
        Assert.True((await checks.CheckAsync(token)).Accepted);

        File.WriteAllText(file, "{\"jti\":[\"t-1\", \"other\"]}");
        clock.Advance(TimeSpan.FromSeconds(2));
        Assert.True((await checks.CheckAsync(token)).Accepted); // not re-checked before the interval
        clock.Advance(TimeSpan.FromSeconds(4));
        Assert.Equal(new TokenCheckResult(false, "revoked"), await checks.CheckAsync(token));

        File.WriteAllText(file, "jti: t-1 is not JSON, this replacement is invalid");
        clock.Advance(TimeSpan.FromSeconds(6));
        Assert.False((await checks.CheckAsync(token)).Accepted); // the last good list keeps applying
        File.Delete(file);
        clock.Advance(TimeSpan.FromSeconds(6));
        Assert.False((await checks.CheckAsync(token)).Accepted); // an unreadable file never clears the list

        File.WriteAllText(file, "{}");
        clock.Advance(TimeSpan.FromSeconds(6));
        Assert.True((await checks.CheckAsync(token)).Accepted);
    }

    // 3-6. introspection against a real HTTP server

    [Fact]
    public async Task ActiveTokenIsAcceptedAndTheRequestFollowsRfc7662()
    {
        await using var server = await new IntrospectionServer().StartAsync();
        server.Respond = _ => Task.FromResult((200, "{\"active\":true,\"sub\":\"user-1\",\"scope\":\"x\"}"));
        using var checks = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri)));
        var token = Jwt(new { sub = "user-1", exp = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeSeconds() });
        Assert.True((await checks.CheckAsync(token)).Accepted);
        var seen = server.Last;
        Assert.Equal("POST", seen.Method);
        Assert.StartsWith("application/x-www-form-urlencoded", seen.ContentType);
        Assert.Contains("application/json", seen.Accept);
        Assert.Equal(token, seen.Form["token"]);
        Assert.Equal("access_token", seen.Form["token_type_hint"]);
        // RFC 6749 2.3.1: both parts form-urlencoded before the Basic encoding
        Assert.Equal("Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes("pso-client:s3cr%3At%26x-never-shown")), seen.Authorization);

        // a response about another subject is a mismatch: inactive
        server.Respond = _ => Task.FromResult((200, "{\"active\":true,\"sub\":\"someone-else\"}"));
        Assert.Equal(new TokenCheckResult(false, "inactive"), await checks.CheckAsync(Jwt(new { sub = "user-1", jti = "other" })));
    }

    [Fact]
    public async Task InactiveTokenIsRejectedWhateverTheFailurePolicy()
    {
        await using var server = await new IntrospectionServer().StartAsync();
        server.Respond = _ => Task.FromResult((200, "{\"active\":false}"));
        foreach (var open in new[] { false, true })
        {
            using var checks = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri, open: open)));
            Assert.Equal(new TokenCheckResult(false, "inactive"), await checks.CheckAsync(Jwt(new { sub = "user-1", open })));
        }
    }

    [Fact]
    public async Task TimeoutIsRejectedClosedAndAcceptedOpen()
    {
        await using var server = await new IntrospectionServer().StartAsync();
        server.Respond = async _ => { await Task.Delay(1500); return (200, "{\"active\":true}"); };
        using var closed = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri, timeoutMs: 300)));
        var started = DateTime.UtcNow;
        Assert.Equal(new TokenCheckResult(false, "introspection_unavailable"), await closed.CheckAsync(Jwt(new { sub = "user-1", n = 1 })));
        Assert.True(DateTime.UtcNow - started < TimeSpan.FromMilliseconds(1300), "the timeout bounds the whole exchange");
        using var open = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri, timeoutMs: 300, open: true)));
        Assert.True((await open.CheckAsync(Jwt(new { sub = "user-1", n = 2 }))).Accepted);
    }

    [Fact]
    public async Task FailuresAreRejectedClosedAcceptedOpenAndNeverCached()
    {
        await using var server = await new IntrospectionServer().StartAsync();
        var token = Jwt(new { sub = "user-1", exp = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeSeconds() });
        foreach (var (status, body) in new[] { (500, "{\"error\":\"down\"}"), (503, "{\"active\":true}"), (401, "{}"), (302, ""), (200, "not json"), (200, "{\"active\":\"true\"}"), (200, "{}"), (200, "[true]") })
        {
            server.Respond = _ => Task.FromResult((status, body));
            using var closed = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri)));
            var before = server.Calls;
            Assert.Equal(new TokenCheckResult(false, "introspection_unavailable"), await closed.CheckAsync(token));
            Assert.Equal(new TokenCheckResult(false, "introspection_unavailable"), await closed.CheckAsync(token));
            Assert.Equal(before + 2, server.Calls); // never cached
            Assert.Equal(0, closed.Introspector!.CacheCount);
            using var open = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri, open: true)));
            Assert.True((await open.CheckAsync(token)).Accepted, $"{status} {body}");
        }
        // a body over 64 KiB is a failure
        server.Respond = _ => Task.FromResult((200, "{\"active\":true,\"pad\":\"" + new string('x', 70_000) + "\"}"));
        using (var c = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri)))) Assert.False((await c.CheckAsync(token)).Accepted);
        // nothing listening: a connection error
        using (var c = new TokenChecks(new TokenCheckSettings(null, 5, Intro("http://127.0.0.1:9/introspect")))) Assert.Equal("introspection_unavailable", (await c.CheckAsync(token)).Reason);
    }

    // 7. the cache: one call per token, never beyond the token's exp

    [Fact]
    public async Task CacheServesRepeatsAndNeverOutlivesTheToken()
    {
        await using var server = await new IntrospectionServer().StartAsync();
        var clock = new ManualClock(T0);
        using var checks = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri, ttl: 3600)), clock);
        var token = Jwt(new { sub = "user-1", exp = T0.ToUnixTimeSeconds() + 2 });
        Assert.True((await checks.CheckAsync(token)).Accepted);
        Assert.True((await checks.CheckAsync(token)).Accepted);
        Assert.Equal(1, server.Calls);
        clock.Advance(TimeSpan.FromSeconds(3)); // past the token's exp, far before CACHE_TTL
        Assert.True((await checks.CheckAsync(token)).Accepted);
        Assert.Equal(2, server.Calls);

        // inactive results are cached too (negative TTL), also bounded by exp
        server.Respond = _ => Task.FromResult((200, "{\"active\":false}"));
        var revoked = Jwt(new { sub = "user-2", exp = T0.ToUnixTimeSeconds() + 100 });
        Assert.False((await checks.CheckAsync(revoked)).Accepted);
        Assert.False((await checks.CheckAsync(revoked)).Accepted);
        Assert.Equal(3, server.Calls);

        // the TTL computation itself
        Assert.Equal(TimeSpan.FromSeconds(2), TokenIntrospector.ActiveTtl(3600, T0.ToUnixTimeSeconds() + 2, null, T0));
        Assert.Equal(TimeSpan.FromSeconds(1), TokenIntrospector.ActiveTtl(3600, T0.ToUnixTimeSeconds() + 2, T0.ToUnixTimeSeconds() + 1, T0));
        Assert.Equal(TimeSpan.FromSeconds(60), TokenIntrospector.ActiveTtl(60, T0.ToUnixTimeSeconds() + 600, T0.ToUnixTimeSeconds() + 900, T0));
        Assert.Equal(TimeSpan.Zero, TokenIntrospector.ActiveTtl(0, T0.ToUnixTimeSeconds() + 600, null, T0));
        Assert.Equal(TimeSpan.Zero, TokenIntrospector.ActiveTtl(60, T0.ToUnixTimeSeconds() - 1, null, T0));
        Assert.Equal(TimeSpan.FromSeconds(10), TokenIntrospector.InactiveTtl(300, T0.ToUnixTimeSeconds() + 10, T0));
        Assert.Equal(TimeSpan.Zero, TokenIntrospector.InactiveTtl(0, T0.ToUnixTimeSeconds() + 10, T0));
        Assert.Equal(64, TokenIntrospector.KeyOf(token).Length);
    }

    [Fact]
    public async Task CacheIsBoundedAndTtlZeroDisablesIt()
    {
        await using var server = await new IntrospectionServer().StartAsync();
        var clock = new ManualClock(T0);
        using var bounded = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri, max: 2)), clock);
        for (var i = 0; i < 5; i++) Assert.True((await bounded.CheckAsync(Jwt(new { sub = "user-1", i, exp = T0.ToUnixTimeSeconds() + 600 }))).Accepted);
        Assert.Equal(2, bounded.Introspector!.CacheCount);
        Assert.Equal(5, server.Calls);
        Assert.True((await bounded.CheckAsync(Jwt(new { sub = "user-1", i = 4, exp = T0.ToUnixTimeSeconds() + 600 }))).Accepted); // the newest stayed
        Assert.Equal(5, server.Calls);
        Assert.True((await bounded.CheckAsync(Jwt(new { sub = "user-1", i = 0, exp = T0.ToUnixTimeSeconds() + 600 }))).Accepted); // the oldest was evicted
        Assert.Equal(6, server.Calls);

        using var uncached = new TokenChecks(new TokenCheckSettings(null, 5, Intro(server.Uri, ttl: 0)), clock);
        var token = Jwt(new { sub = "user-1", exp = T0.ToUnixTimeSeconds() + 600 });
        await uncached.CheckAsync(token); await uncached.CheckAsync(token);
        Assert.Equal(8, server.Calls);
    }

    // 8. configuration validation

    [Fact]
    public void ConfigurationIsValidatedWithoutEchoingTheSecret()
    {
        var ok = PsoSettings.FromEnvironment(BaseEnv(new()
        {
            ["PSO_JWT_INTROSPECTION_URI"] = "http://127.0.0.1:8443/introspect", ["PSO_JWT_INTROSPECTION_CLIENT_ID"] = "pso-client", ["PSO_JWT_INTROSPECTION_CLIENT_SECRET"] = Secret,
            ["PSO_JWT_INTROSPECTION_ON_FAILURE"] = "open", ["PSO_JWT_INTROSPECTION_TIMEOUT_MS"] = "500",
        }));
        var intro = ok.TokenChecks.Introspection!;
        Assert.Equal((Secret, 500, 60, 300, 10_000, true), (intro.ClientSecret, intro.TimeoutMs, intro.CacheTtlSeconds, intro.NegativeCacheTtlSeconds, intro.CacheMaxEntries, intro.FailOpen));
        Assert.DoesNotContain(Secret, ok.ToString());
        Assert.DoesNotContain(Secret, ok.TokenChecks.ToString());
        Assert.False(PsoSettings.FromEnvironment(BaseEnv()).TokenChecks.Enabled);

        Dictionary<string, string> With(params (string K, string V)[] kv)
        {
            var d = new Dictionary<string, string> { ["PSO_JWT_INTROSPECTION_URI"] = "https://idp.example.com/introspect", ["PSO_JWT_INTROSPECTION_CLIENT_ID"] = "pso-client", ["PSO_JWT_INTROSPECTION_CLIENT_SECRET"] = Secret };
            foreach (var (k, v) in kv) { if (v.Length == 0) d.Remove(k); else d[k] = v; }
            return d;
        }
        void Expect(Dictionary<string, string> extra, string fragment, bool withJwt = true)
        {
            var e = Refused(extra, withJwt);
            Assert.Contains(e.Problems, x => x.Contains(fragment, StringComparison.Ordinal));
            Assert.DoesNotContain(Secret, e.Message);
            Assert.DoesNotContain("s3cr", e.Message);
        }
        Expect(With(("PSO_JWT_INTROSPECTION_URI", "http://idp.example.com/introspect")), "PSO_JWT_INTROSPECTION_URI: must use https");
        Expect(With(("PSO_JWT_INTROSPECTION_URI", "http://10.0.0.5/introspect")), "PSO_JWT_INTROSPECTION_URI: must use https");
        Expect(With(("PSO_JWT_INTROSPECTION_URI", "https://user:pw@idp.example.com/introspect")), "credentials in the URL");
        Expect(With(("PSO_JWT_INTROSPECTION_URI", "/introspect")), "absolute");
        Expect(With(("PSO_JWT_INTROSPECTION_URI", "https://169.254.169.254/introspect")), "blocked address");
        Expect(With(("PSO_JWT_INTROSPECTION_URI", "https://10.0.0.5:8443/introspect")), "PSO_JWT_INTROSPECTION_PRIVATE_HOSTS");
        Assert.NotNull(PsoSettings.FromEnvironment(BaseEnv(With(("PSO_JWT_INTROSPECTION_URI", "https://10.0.0.5:8443/introspect"), ("PSO_JWT_INTROSPECTION_PRIVATE_HOSTS", "10.0.0.5:8443")))).TokenChecks.Introspection);
        var prod = With(("PSO_JWT_INTROSPECTION_URI", "http://127.0.0.1:8080/introspect"));
        prod["PSO_ENV"] = "production";
        Expect(prod, "PSO_JWT_INTROSPECTION_URI: plain http is refused in production");
        Expect(With(("PSO_JWT_INTROSPECTION_CLIENT_ID", "")), "PSO_JWT_INTROSPECTION_CLIENT_ID is required");
        Expect(With(("PSO_JWT_INTROSPECTION_CLIENT_SECRET", "")), "PSO_JWT_INTROSPECTION_CLIENT_SECRET or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE is required");
        var secretFile = TempFile("  file-secret-value \n");
        Expect(With(("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE", secretFile)), "are exclusive");
        Assert.Equal("file-secret-value", PsoSettings.FromEnvironment(BaseEnv(With(("PSO_JWT_INTROSPECTION_CLIENT_SECRET", ""), ("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE", secretFile)))).TokenChecks.Introspection!.ClientSecret);
        Expect(With(("PSO_JWT_INTROSPECTION_CLIENT_SECRET", ""), ("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE", TempFile(" \n"))), "is empty");
        Expect(With(("PSO_JWT_INTROSPECTION_CLIENT_SECRET", ""), ("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE", TempFile(new string('a', 5000)))), "larger than 4 KiB");
        Expect(With(("PSO_JWT_INTROSPECTION_CLIENT_SECRET", ""), ("PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE", "/nonexistent/secret")), "does not exist");
        Expect(With(("PSO_JWT_INTROSPECTION_TIMEOUT_MS", "50")), "PSO_JWT_INTROSPECTION_TIMEOUT_MS must be a whole number between 100 and 10000");
        Expect(With(("PSO_JWT_INTROSPECTION_TIMEOUT_MS", "1.5")), "PSO_JWT_INTROSPECTION_TIMEOUT_MS");
        Expect(With(("PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS", "3601")), "PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS");
        Expect(With(("PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS", "-1")), "PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS");
        Expect(With(("PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES", "0")), "PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES");
        Expect(With(("PSO_JWT_INTROSPECTION_ON_FAILURE", "ignore")), "PSO_JWT_INTROSPECTION_ON_FAILURE must be closed or open");
        Expect(With(("PSO_JWT_INTROSPECTION_PRIVATE_HOSTS", "*.internal")), "is not host:port");
        Expect(new() { ["PSO_JWT_INTROSPECTION_CLIENT_SECRET"] = Secret }, "PSO_JWT_INTROSPECTION_CLIENT_SECRET has no effect without PSO_JWT_INTROSPECTION_URI");
        Expect(new() { ["PSO_JWT_REVOCATION_RELOAD_SECONDS"] = "10" }, "has no effect without PSO_JWT_REVOCATION_FILE");
        Expect(new() { ["PSO_JWT_REVOCATION_FILE"] = TempFile("{}"), ["PSO_JWT_REVOCATION_RELOAD_SECONDS"] = "0" }, "PSO_JWT_REVOCATION_RELOAD_SECONDS must be a whole number between 1 and 300");
        Expect(With(), "PSO_JWT_INTROSPECTION_URI needs JWT validation", withJwt: false);
        Expect(new() { ["PSO_JWT_REVOCATION_FILE"] = TempFile("{}") }, "PSO_JWT_REVOCATION_FILE needs JWT validation", withJwt: false);
    }

    // end to end: the real JwtBearer pipeline, a real introspection server, a revocation file

    [Fact]
    public async Task RejectionsAreTheOrdinaryInvalidToken401()
    {
        await using var server = await new IntrospectionServer().StartAsync();
        server.Respond = form =>
        {
            var claims = TokenChecks.ClaimsOf(form["token"]);
            return Task.FromResult((200, claims.Sub == "inactive-user" ? "{\"active\":false}" : $"{{\"active\":true,\"sub\":\"{claims.Sub}\"}}"));
        };
        using var issuer = new TestIssuer("https://idp.test", "pso-api");
        var env = BaseEnv(new()
        {
            ["PSO_RATE_LIMIT_BURST"] = "1000", ["PSO_LOG_FORMAT"] = "text", ["PSO_JWT_REVOCATION_FILE"] = TempFile("{\"jti\":[\"revoked-1\"]}"),
            ["PSO_JWT_INTROSPECTION_URI"] = server.Uri, ["PSO_JWT_INTROSPECTION_CLIENT_ID"] = "pso-client", ["PSO_JWT_INTROSPECTION_CLIENT_SECRET"] = Secret,
        });
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        b.AddPso(PsoSettings.FromEnvironment(env));
        issuer.Trust(b.Services);
        await using var app = b.Build();
        app.UsePso();
        app.MapPsoGroup().MapGet("/whoami", (HttpContext ctx) => Results.Ok(new { sub = ctx.User.FindFirst("sub")?.Value }));
        await app.StartAsync();
        var http = app.GetTestClient();

        async Task<(HttpStatusCode Status, string? Challenge, JsonNode? Body)> Call(string token)
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, "/whoami");
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            var r = await http.SendAsync(req);
            var text = await r.Content.ReadAsStringAsync();
            return (r.StatusCode, r.Headers.WwwAuthenticate.ToString(), text.Length > 0 ? JsonNode.Parse(text) : null);
        }

        var anaToken = issuer.Token("ana", claims: new Dictionary<string, object> { ["jti"] = "fresh-1" });
        var ok = await Call(anaToken);
        Assert.Equal(HttpStatusCode.OK, ok.Status);
        Assert.Equal("ana", (string?)ok.Body!["sub"]);
        Assert.Equal(anaToken, server.Last.Form["token"]); // the introspection server saw the validated JWT
        var expired = await Call(issuer.Token("ana", lifetime: TimeSpan.FromMinutes(-10)));
        Assert.Equal(HttpStatusCode.Unauthorized, expired.Status);
        var callsBefore = server.Calls;
        var revoked = await Call(issuer.Token("ana", claims: new Dictionary<string, object> { ["jti"] = "revoked-1" }));
        Assert.Equal(callsBefore, server.Calls); // the revocation list answers before introspection
        var inactive = await Call(issuer.Token("inactive-user"));
        foreach (var r in new[] { revoked, inactive })
        {
            Assert.Equal(HttpStatusCode.Unauthorized, r.Status);
            Assert.Equal(expired.Challenge, r.Challenge);
            Assert.Equal("PSO_AUTH_UNAUTHORIZED", (string?)r.Body!["code"]);
            Assert.Equal(((JsonObject)expired.Body!).Select(x => x.Key).Order(), ((JsonObject)r.Body!).Select(x => x.Key).Order());
            Assert.Equal((string?)expired.Body!["detail"], (string?)r.Body!["detail"]);
            Assert.DoesNotContain("revoked", r.Body.ToJsonString());
            Assert.DoesNotContain("inactive", r.Body.ToJsonString());
        }
        await app.StopAsync();
    }
}
