using System.Diagnostics;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Pso.Http;
using Pso.Observability;
using Pso.Problems;
using Xunit;

namespace Pso.Tests;

/// <summary>A real upstream on 127.0.0.1 (Kestrel): counts the requests and answers what <see cref="Answer"/> says for the n-th one (1-based).</summary>
internal sealed class CountingUpstream : IAsyncDisposable
{
    private readonly WebApplication _app;
    private readonly List<long> _at = [];
    public Func<int, (int Status, string? RetryAfter, int DelayMs)> Answer { get; set; } = _ => (200, null, 0);
    public int Port { get; private set; }
    public int Calls { get { lock (_at) return _at.Count; } }
    /// <summary>Arrival times of the requests in milliseconds (Stopwatch based).</summary>
    public List<long> Arrivals { get { lock (_at) return [.. _at]; } }

    public CountingUpstream()
    {
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.Logging.ClearProviders();
        b.WebHost.UseKestrel().UseUrls("http://127.0.0.1:0");
        _app = b.Build();
        _app.Run(async ctx =>
        {
            int n;
            lock (_at) { _at.Add(Stopwatch.GetTimestamp() * 1000 / Stopwatch.Frequency); n = _at.Count; }
            var (status, retryAfter, delay) = Answer(n);
            if (delay > 0) await Task.Delay(delay);
            ctx.Response.StatusCode = status;
            if (retryAfter is not null) ctx.Response.Headers.RetryAfter = retryAfter;
            ctx.Response.ContentType = "application/json";
            await ctx.Response.WriteAsync("{\"n\":" + n + "}");
        });
    }

    public async Task<CountingUpstream> StartAsync()
    {
        await _app.StartAsync();
        Port = new Uri(_app.Urls.First()).Port;
        return this;
    }

    public async ValueTask DisposeAsync() { await _app.StopAsync(); await _app.DisposeAsync(); }
}

/// <summary>Outbound retries and the circuit breaker of IPsoServiceClient against real local HTTP servers (the shared resilience semantics).</summary>
public sealed class UpstreamResilienceTests
{
    private static PsoSettings Settings(CountingUpstream up, Dictionary<string, string>? extra = null)
    {
        var env = new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "orders", ["PSO_UPSTREAM_STOCK"] = $"127.0.0.1:{up.Port}", ["PSO_UPSTREAM_STOCK_TLS"] = "false" };
        foreach (var (k, v) in extra ?? []) env["PSO_UPSTREAM_STOCK_" + k] = v;
        return PsoSettings.FromEnvironment(env);
    }

    private static (IPsoServiceClient Client, PsoUpstreamCircuits Circuits, PsoMetrics Metrics, ServiceProvider Services) Client(PsoSettings s)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton(Options.Create(s));
        services.AddSingleton<PsoMetrics>();
        PsoServiceClient.Register(services, s);
        var sp = services.BuildServiceProvider();
        return (sp.GetRequiredService<IPsoServiceClient>(), sp.GetRequiredService<PsoUpstreamCircuits>(), sp.GetRequiredService<PsoMetrics>(), sp);
    }

    private static Task<HttpResponseMessage> Send(IPsoServiceClient c, HttpMethod m, string? idempotencyKey = null)
    {
        var req = new HttpRequestMessage(m, "/items") { Content = m == HttpMethod.Get ? null : new StringContent("{\"a\":1}", System.Text.Encoding.UTF8, "application/json") };
        if (idempotencyKey is not null) req.Headers.Add("idempotency-key", idempotencyKey);
        return c.SendAsync("stock", req);
    }

    [Fact]
    public async Task AGetAnswered503IsRetriedUpToMaxAttemptsAndTheLastFailureIsMappedAsBefore()
    {
        await using var up = await new CountingUpstream { Answer = _ => (503, null, 0) }.StartAsync();
        var (c, circuits, metrics, sp) = Client(Settings(up, new() { ["RETRY_MAX_ATTEMPTS"] = "3", ["RETRY_BACKOFF_MS"] = "1", ["RETRY_MAX_BACKOFF_MS"] = "5" }));
        await using var scope = sp;
        var ex = await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.Equal("upstream_unavailable", ex.Kind);
        Assert.Equal(503, ex.UpstreamStatus);
        Assert.False(ex.CircuitOpen);
        Assert.Equal(3, up.Calls);
        Assert.Equal(2, circuits.Retries("stock"));
        Assert.Contains("pso_upstream_retries_total{service=\"orders\",upstream=\"stock\"} 2", metrics.Render());
    }

    [Fact]
    public async Task ByDefaultAGetIsTriedTwiceAndA502Or504IsRetriedButNot500Or404()
    {
        await using var up = await new CountingUpstream { Answer = _ => (504, null, 0) }.StartAsync();
        var (c, _, _, sp) = Client(Settings(up));
        await using var scope = sp;
        Assert.Equal("upstream_timeout", (await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get))).Kind);
        Assert.Equal(2, up.Calls);
        up.Answer = _ => (502, null, 0);
        Assert.Equal("bad_gateway", (await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Delete))).Kind);
        Assert.Equal(4, up.Calls);
        up.Answer = _ => (500, null, 0);
        Assert.Equal("bad_gateway", (await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get))).Kind);
        Assert.Equal(5, up.Calls);
        up.Answer = _ => (404, null, 0);
        Assert.Equal("upstream_not_found", (await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get))).Kind);
        Assert.Equal(6, up.Calls);
        up.Answer = n => (n == 7 ? 503 : 200, null, 0);
        using var res = await Send(c, HttpMethod.Get);
        Assert.Equal(200, (int)res.StatusCode);
        Assert.Equal(8, up.Calls);
    }

    [Fact]
    public async Task APostIsRetriedOnlyWithAnIdempotencyKeyAndRetryNonIdempotent()
    {
        await using var up = await new CountingUpstream { Answer = _ => (503, null, 0) }.StartAsync();
        var (c, _, _, sp) = Client(Settings(up, new() { ["RETRY_MAX_ATTEMPTS"] = "3", ["RETRY_BACKOFF_MS"] = "1" }));
        await using var scope = sp;
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Post));
        Assert.Equal(1, up.Calls);
        // behaviour change: a key alone is no longer enough
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Post, "k-1"));
        Assert.Equal(2, up.Calls);
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, new HttpMethod("PATCH"), "k-2"));
        Assert.Equal(3, up.Calls);

        await using var up2 = await new CountingUpstream { Answer = _ => (503, null, 0) }.StartAsync();
        var (c2, _, _, sp2) = Client(Settings(up2, new() { ["RETRY_MAX_ATTEMPTS"] = "3", ["RETRY_BACKOFF_MS"] = "1", ["RETRY_NON_IDEMPOTENT"] = "true" }));
        await using var scope2 = sp2;
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c2, HttpMethod.Post));
        Assert.Equal(1, up2.Calls);
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c2, HttpMethod.Post, "k-3"));
        Assert.Equal(4, up2.Calls);
        // a body that cannot be re-sent is never retried
        var streamed = new HttpRequestMessage(HttpMethod.Put, "/items") { Content = new StreamContent(new MemoryStream([1, 2, 3])) };
        await Assert.ThrowsAsync<PsoUpstreamException>(() => c2.SendAsync("stock", streamed));
        Assert.Equal(5, up2.Calls);
    }

    [Fact]
    public async Task RetryAfterReplacesTheComputedDelayAndIsNotCappedByMaxBackoff()
    {
        await using var up = await new CountingUpstream { Answer = n => n == 1 ? (503, "1", 0) : (200, null, 0) }.StartAsync();
        var (c, _, _, sp) = Client(Settings(up, new() { ["RETRY_BACKOFF_MS"] = "1", ["RETRY_MAX_BACKOFF_MS"] = "10" }));
        await using var scope = sp;
        using var res = await Send(c, HttpMethod.Get);
        Assert.Equal(200, (int)res.StatusCode);
        var at = up.Arrivals;
        Assert.Equal(2, at.Count);
        Assert.True(at[1] - at[0] >= 950, $"waited {at[1] - at[0]} ms");

        // an unparseable Retry-After is ignored: the computed (tiny) delay
        up.Answer = n => n == 3 ? (503, "soon", 0) : (200, null, 0);
        var sw = Stopwatch.StartNew();
        using var res2 = await Send(c, HttpMethod.Get);
        Assert.Equal(4, up.Calls);
        Assert.True(sw.ElapsedMilliseconds < 900, $"took {sw.ElapsedMilliseconds} ms");
    }

    [Fact]
    public async Task TheBackoffIsBoundedByTheCaps()
    {
        await using var up = await new CountingUpstream { Answer = _ => (503, null, 0) }.StartAsync();
        var (c, _, _, sp) = Client(Settings(up, new() { ["RETRY_MAX_ATTEMPTS"] = "5", ["RETRY_BACKOFF_MS"] = "50", ["RETRY_MAX_BACKOFF_MS"] = "100" }));
        await using var scope = sp;
        await Send(c, HttpMethod.Get).ContinueWith(_ => { });
        var sw = Stopwatch.StartNew();
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.Equal(10, up.Calls);
        // caps 50 + 100 + 100 + 100 = 350 ms of waits at most, plus slack for five local round trips
        Assert.True(sw.ElapsedMilliseconds < 350 + 1500, $"took {sw.ElapsedMilliseconds} ms");
    }

    [Fact]
    public async Task ARetryIsNotStartedWhenItsWaitWouldEndAfterTheDeadline()
    {
        await using var up = await new CountingUpstream { Answer = _ => (503, "30", 0) }.StartAsync();
        var (c, _, _, sp) = Client(Settings(up, new() { ["RETRY_MAX_ATTEMPTS"] = "3" }));
        await using var scope = sp;
        var sw = Stopwatch.StartNew();
        var ex = await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.Equal(503, ex.UpstreamStatus);
        Assert.Equal(1, up.Calls);
        Assert.True(sw.ElapsedMilliseconds < 3000, $"took {sw.ElapsedMilliseconds} ms");
    }

    [Fact]
    public async Task TheCircuitOpensAfterTheThresholdFailsFastHalfOpensAndClosesOnSuccess()
    {
        await using var up = await new CountingUpstream { Answer = _ => (503, null, 0) }.StartAsync();
        var (c, circuits, metrics, sp) = Client(Settings(up, new() { ["RETRY_MAX_ATTEMPTS"] = "1", ["CIRCUIT_BREAKER"] = "true", ["CIRCUIT_FAILURE_THRESHOLD"] = "3", ["CIRCUIT_OPEN_MS"] = "400" }));
        await using var scope = sp;
        for (var i = 0; i < 3; i++) Assert.False((await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get))).CircuitOpen);
        Assert.Equal(3, up.Calls);
        Assert.Equal(new PsoCircuitSnapshot("stock", "open", 3, 1), circuits.Snapshot("stock"));
        Assert.Contains("pso_upstream_circuit_state{service=\"orders\",upstream=\"stock\"} 1", metrics.Render());

        for (var i = 0; i < 5; i++)
        {
            var open = await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
            Assert.True(open.CircuitOpen);
            Assert.Equal("upstream_unavailable", open.Kind);
            Assert.Null(open.UpstreamStatus);
            Assert.Equal(1, open.RetryAfterSeconds);
        }
        Assert.Equal(3, up.Calls); // no network I/O while open

        await Task.Delay(500);
        up.Answer = _ => (200, null, 0);
        using (var res = await Send(c, HttpMethod.Get)) Assert.Equal(200, (int)res.StatusCode);
        Assert.Equal(4, up.Calls);
        Assert.Equal(new PsoCircuitSnapshot("stock", "closed", 0, 1), circuits.Snapshot("stock"));
        using (var res = await Send(c, HttpMethod.Get)) Assert.Equal(200, (int)res.StatusCode);
        Assert.Equal(5, up.Calls);
    }

    [Fact]
    public async Task AProbeFailureReOpensTheCircuitForAFreshOpenTime()
    {
        await using var up = await new CountingUpstream { Answer = _ => (500, null, 0) }.StartAsync();
        var (c, circuits, _, sp) = Client(Settings(up, new() { ["CIRCUIT_BREAKER"] = "true", ["CIRCUIT_FAILURE_THRESHOLD"] = "2", ["CIRCUIT_OPEN_MS"] = "300" }));
        await using var scope = sp;
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get)); // 500: not retried, one failure
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.Equal(2, up.Calls);
        Assert.Equal("open", circuits.Snapshot("stock")!.State);
        await Task.Delay(400);
        var probe = await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.False(probe.CircuitOpen);
        Assert.Equal(3, up.Calls); // exactly one probe reached the server
        var s = circuits.Snapshot("stock")!;
        Assert.Equal("open", s.State);
        Assert.Equal(2, s.Opens);
        Assert.True((await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get))).CircuitOpen);
        Assert.Equal(3, up.Calls);
    }

    [Fact]
    public async Task HalfOpenLetsOnlyTheConfiguredNumberOfProbesThrough()
    {
        await using var up = await new CountingUpstream { Answer = _ => (503, null, 0) }.StartAsync();
        var (c, circuits, _, sp) = Client(Settings(up, new() { ["RETRY_MAX_ATTEMPTS"] = "1", ["CIRCUIT_BREAKER"] = "true", ["CIRCUIT_FAILURE_THRESHOLD"] = "1", ["CIRCUIT_OPEN_MS"] = "200" }));
        await using var scope = sp;
        await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        await Task.Delay(300);
        up.Answer = _ => (200, null, 400);
        var probe = Send(c, HttpMethod.Get);
        await Task.Delay(100);
        var extra = await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.True(extra.CircuitOpen);
        using (var res = await probe) Assert.Equal(200, (int)res.StatusCode);
        Assert.Equal(2, up.Calls);
        Assert.Equal("closed", circuits.Snapshot("stock")!.State);
    }

    [Fact]
    public async Task A4xxIsASuccessForTheCircuitAndARetryLoopStopsWhenTheCircuitOpens()
    {
        await using var up = await new CountingUpstream { Answer = _ => (404, null, 0) }.StartAsync();
        var (c, circuits, _, sp) = Client(Settings(up, new() { ["RETRY_MAX_ATTEMPTS"] = "5", ["RETRY_BACKOFF_MS"] = "1", ["CIRCUIT_BREAKER"] = "true", ["CIRCUIT_FAILURE_THRESHOLD"] = "2" }));
        await using var scope = sp;
        for (var i = 0; i < 4; i++) await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.Equal("closed", circuits.Snapshot("stock")!.State);
        up.Answer = _ => (503, null, 0);
        var ex = await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get));
        Assert.Equal(6, up.Calls); // two attempts opened it; the three other attempts were not made
        Assert.False(ex.CircuitOpen); // the answer is the last failure
        Assert.Equal(503, ex.UpstreamStatus);
        Assert.Equal("open", circuits.Snapshot("stock")!.State);
    }

    [Fact]
    public async Task AConnectionFailureIsRetriedAndCountsForTheCircuit()
    {
        int port;
        using (var l = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0)) { l.Start(); port = ((System.Net.IPEndPoint)l.LocalEndpoint).Port; }
        var s = PsoSettings.FromEnvironment(new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "orders", ["PSO_UPSTREAM_STOCK"] = $"127.0.0.1:{port}", ["PSO_UPSTREAM_STOCK_TLS"] = "false",
            ["PSO_UPSTREAM_STOCK_RETRY_MAX_ATTEMPTS"] = "3", ["PSO_UPSTREAM_STOCK_RETRY_BACKOFF_MS"] = "1", ["PSO_UPSTREAM_STOCK_CIRCUIT_BREAKER"] = "true", ["PSO_UPSTREAM_STOCK_CIRCUIT_FAILURE_THRESHOLD"] = "3",
        });
        var (c, circuits, _, sp) = Client(s);
        await using var scope = sp;
        Assert.Equal("upstream_unavailable", (await Assert.ThrowsAsync<PsoUpstreamException>(() => Send(c, HttpMethod.Get))).Kind);
        Assert.Equal(2, circuits.Retries("stock"));
        Assert.Equal("open", circuits.Snapshot("stock")!.State);
    }

    [Fact]
    public async Task TheProblemAnswerOfAnOpenCircuitCarriesRetryAfter()
    {
        var http = new DefaultHttpContext();
        http.Response.Body = new MemoryStream();
        await new PsoExceptionHandler(NullLogger<PsoExceptionHandler>.Instance).TryHandleAsync(http, new PsoUpstreamException("upstream_unavailable", "stock") { CircuitOpen = true, RetryAfterSeconds = 7 }, default);
        Assert.Equal(503, http.Response.StatusCode);
        Assert.Equal("7", http.Response.Headers.RetryAfter.ToString());
    }

    [Fact]
    public void TheNewSuffixesAreNotUpstreamsAndDefaultsFollowTheSpec()
    {
        var s = PsoSettings.FromEnvironment(new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "orders", ["PSO_UPSTREAM_STOCK"] = "stock:8443", ["PSO_UPSTREAM_BILLING_API"] = "billing:8443",
            ["PSO_UPSTREAM_STOCK_RETRY_MAX_ATTEMPTS"] = "4", ["PSO_UPSTREAM_STOCK_RETRY_BACKOFF_MS"] = "3000", ["PSO_UPSTREAM_STOCK_RETRY_NON_IDEMPOTENT"] = "TRUE",
            ["PSO_UPSTREAM_STOCK_CIRCUIT_BREAKER"] = "true", ["PSO_UPSTREAM_STOCK_CIRCUIT_FAILURE_THRESHOLD"] = "7", ["PSO_UPSTREAM_STOCK_CIRCUIT_OPEN_MS"] = "1000",
            ["PSO_UPSTREAM_STOCK_CIRCUIT_HALF_OPEN_PROBES"] = "2", ["PSO_UPSTREAM_STOCK_RETRY_MAX_BACKOFF_MS"] = "",
        });
        Assert.Equal(["billing-api", "stock"], s.Upstreams.Keys.Order().ToArray());
        Assert.Equal(new UpstreamResilience(4, 3000, 3000, true, true, 7, 1000, 2), s.Upstreams["stock"].Resilience);
        Assert.Equal(new UpstreamResilience(2, 100, 2000, false, false, 5, 30_000, 1), s.Upstreams["billing-api"].Resilience);
    }

    [Theory]
    [InlineData("RETRY_MAX_ATTEMPTS", "0")]
    [InlineData("RETRY_MAX_ATTEMPTS", "6")]
    [InlineData("RETRY_MAX_ATTEMPTS", "two")]
    [InlineData("RETRY_BACKOFF_MS", "0")]
    [InlineData("RETRY_BACKOFF_MS", "-5")]
    [InlineData("RETRY_MAX_BACKOFF_MS", "60001")]
    [InlineData("RETRY_NON_IDEMPOTENT", "yes")]
    [InlineData("CIRCUIT_BREAKER", "1")]
    [InlineData("CIRCUIT_FAILURE_THRESHOLD", "1001")]
    [InlineData("CIRCUIT_OPEN_MS", "99")]
    [InlineData("CIRCUIT_HALF_OPEN_PROBES", "0")]
    [InlineData("CIRCUIT_HALF_OPEN_PROBES", "1.5")]
    public void AnInvalidValueIsAStartUpErrorNamingTheVariable(string suffix, string value)
    {
        var ex = Assert.Throws<PsoConfigurationException>(() => PsoSettings.FromEnvironment(new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "orders", ["PSO_UPSTREAM_STOCK"] = "stock:8443", [$"PSO_UPSTREAM_STOCK_{suffix}"] = value,
        }));
        Assert.Contains(ex.Problems, p => p.StartsWith($"PSO_UPSTREAM_STOCK_{suffix} ", StringComparison.Ordinal));
        Assert.DoesNotContain(ex.Problems, p => p.Contains("must be host:port", StringComparison.Ordinal));
    }

    [Fact]
    public void AMaxBackoffBelowTheBackoffIsRefused()
    {
        var ex = Assert.Throws<PsoConfigurationException>(() => PsoSettings.FromEnvironment(new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "orders", ["PSO_UPSTREAM_STOCK"] = "stock:8443", ["PSO_UPSTREAM_STOCK_RETRY_BACKOFF_MS"] = "500", ["PSO_UPSTREAM_STOCK_RETRY_MAX_BACKOFF_MS"] = "200",
        }));
        Assert.Contains(ex.Problems, p => p.StartsWith("PSO_UPSTREAM_STOCK_RETRY_MAX_BACKOFF_MS must be an integer between 500 and 60000", StringComparison.Ordinal));
    }
}
