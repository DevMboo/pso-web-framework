using System.ComponentModel.DataAnnotations;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;
using Pso.Dispatch;
using Pso.EntityFrameworkCore;
using Pso.Problems;
using Pso.Security;
using Xunit;

namespace Pso.Tests;

public sealed class Product
{
    public Guid Id { get; set; }
    public string Name { get; set; } = "";
    public decimal Price { get; set; }
}

public sealed class CatalogDb(DbContextOptions<CatalogDb> o) : DbContext(o)
{
    public DbSet<Product> Products => Set<Product>();
    protected override void OnModelCreating(ModelBuilder m) => m.AddPsoOutbox();
}

public sealed record ProductRequest([Required, StringLength(80, MinimumLength = 1)] string Name, [Range(0.01, 1_000_000)] decimal Price);

[ApiController]
[Route("products")]
public sealed class ProductsController(CatalogDb db, IPsoOutbox outbox, Pso.Channels.IPsoChannels channels) : ControllerBase
{
    [HttpGet]
    [RequireScopes("customers:read")]
    public async Task<IActionResult> List() => Ok(await db.Products.Select(p => new { p.Id, p.Name }).ToListAsync());

    [HttpPost]
    [RequireScopes("customers:read")]
    [Authorize(Roles = "admin")]
    public async Task<IActionResult> Create(ProductRequest req)
    {
        var p = new Product { Id = Guid.NewGuid(), Name = req.Name, Price = req.Price };
        db.Products.Add(p);
        outbox.Add("catalog.product-created", new { productId = p.Id.ToString(), name = p.Name, price = p.Price.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture) });
        outbox.AddChannelEvent(channels, "products", "catalog.product-created", new { productId = p.Id.ToString(), name = p.Name });
        await db.SaveChangesAsync();
        return Created($"/catalog/products/{p.Id}", new { p.Id, p.Name });
    }

    [HttpDelete("{id}")]
    [RequireScopes("products:write")]
    public IActionResult Delete(Guid id) => NoContent();

    [HttpGet("{id}")]
    public IActionResult Get(Guid id) => throw PsoProblemException.NotFound($"product {id} does not exist");

    [HttpGet("status/public")]
    [AllowAnonymous]
    public IActionResult Status() => Ok(new { ok = true });

    [HttpGet("crash/now")]
    [AllowAnonymous]
    public IActionResult Crash() => throw new InvalidOperationException("password=hunter2");
}

public sealed class IntegrationTests : IAsyncLifetime
{
    private static readonly JsonNode Jwt = ConformanceTests.Load("jwt/cases.json");
    private static string Token(string name) => (string)Jwt["cases"]!.AsArray().First(c => (string)c!["name"]! == name)!["token"]!;
    private WebApplication _app = null!;
    private HttpClient _http = null!;
    private SqliteConnection _sql = null!;
    private readonly string _events = Directory.CreateTempSubdirectory("pso-events").FullName;

    public async ValueTask InitializeAsync()
    {
        File.WriteAllText(Path.Combine(_events, "catalog.events.json"), """
            { "events": [ { "name": "catalog.product-created", "version": 1, "channel": "catalog", "key": "productId",
              "schema": { "type": "object", "required": ["productId", "name", "price"], "additionalProperties": false,
                "properties": { "productId": { "type": "string" }, "name": { "type": "string", "minLength": 1 }, "price": { "type": "string", "pattern": "^\\d+\\.\\d{2}$" } } } } ] }
            """);
        File.WriteAllText(Path.Combine(_events, "channels.events.json"), ChannelsTests.Declaration);
        var env = new Dictionary<string, string>
        {
            ["PSO_SERVICE_NAME"] = "catalog", ["PSO_SERVICE_PREFIX"] = "/catalog", ["PSO_JWT_ISSUER"] = (string)Jwt["issuer"]!, ["PSO_JWT_AUDIENCE"] = (string)Jwt["audience"]!,
            ["PSO_JWT_JWKS_URI"] = "https://idp.test/jwks", ["PSO_JWT_ALGORITHMS"] = "ES256", ["PSO_RATE_LIMIT_BURST"] = "1000", ["PSO_HTTP_MAX_BODY_BYTES"] = "4096",
            ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "memory", ["PSO_DISPATCH_OUTBOX_ENABLED"] = "true", ["PSO_LOG_FORMAT"] = "text",
        };
        // Development: the host validates every service registration at start-up, as a generated service's test host does
        var b = WebApplication.CreateBuilder(new WebApplicationOptions { EnvironmentName = "Development" });
        b.WebHost.UseTestServer();
        var pso = b.AddPso(PsoSettings.FromEnvironment(env));
        pso.EventsDirectory = _events;
        _sql = new SqliteConnection("Data Source=:memory:");
        _sql.Open();
        // PSO_TEST_POSTGRES (an Npgsql connection string): the same tests on a real PostgreSQL, in a database of their own. SQLite does not
        // enforce the timestamp kinds Npgsql enforces for the shared pso_outbox columns
        var pg = Environment.GetEnvironmentVariable("PSO_TEST_POSTGRES");
        if (string.IsNullOrEmpty(pg)) b.Services.AddDbContext<CatalogDb>(o => o.UseSqlite(_sql));
        else { var conn = $"{pg};Database=pso_test_{Guid.NewGuid():N}"; b.Services.AddDbContext<CatalogDb>(o => o.UseNpgsql(conn)); }
        pso.AddPsoDatabase<CatalogDb>();
        b.Services.AddControllers().AddApplicationPart(typeof(ProductsController).Assembly);
        var keys = new JsonWebKeySet(Jwt["jwks"]!.ToJsonString());
        var oidc = new OpenIdConnectConfiguration();
        foreach (var k in keys.GetSigningKeys()) oidc.SigningKeys.Add(k);
        b.Services.PostConfigure<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme, o => o.ConfigurationManager = new StaticConfigurationManager<OpenIdConnectConfiguration>(oidc));
        _app = b.Build();
        _app.UsePso();
        _app.MapPsoGroup().MapControllers();
        using (var scope = _app.Services.CreateScope()) scope.ServiceProvider.GetRequiredService<CatalogDb>().Database.EnsureCreated();
        await _app.StartAsync();
        _http = _app.GetTestClient();
    }

    public async ValueTask DisposeAsync()
    {
        await _app.StopAsync();
        if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("PSO_TEST_POSTGRES")))
            using (var scope = _app.Services.CreateScope()) await scope.ServiceProvider.GetRequiredService<CatalogDb>().Database.EnsureDeletedAsync();
        await _app.DisposeAsync();
        _sql.Dispose();
    }

    private HttpRequestMessage Req(HttpMethod m, string path, string? token = "valid token", string? json = null, string? correlation = null)
    {
        var r = new HttpRequestMessage(m, path);
        if (token is not null) r.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Token(token));
        if (correlation is not null) r.Headers.Add("X-Correlation-ID", correlation);
        if (json is not null) r.Content = new StringContent(json, Encoding.UTF8, "application/json");
        return r;
    }

    private static async Task<JsonObject> Problem(HttpResponseMessage r)
    {
        Assert.Equal("application/problem+json", r.Content.Headers.ContentType?.MediaType);
        return JsonNode.Parse(await r.Content.ReadAsStringAsync())!.AsObject();
    }

    [Fact]
    public async Task SecurityProblemsAndPipeline()
    {
        var live = await _http.GetAsync("/health/live");
        Assert.Equal(HttpStatusCode.OK, live.StatusCode);
        Assert.Equal(HttpStatusCode.OK, (await _http.GetAsync("/health/ready")).StatusCode);

        var r = await _http.SendAsync(Req(HttpMethod.Get, "/catalog/products", token: null));
        Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
        Assert.Equal("PSO_AUTH_UNAUTHORIZED", (string)(await Problem(r))["code"]!);
        Assert.Equal("Bearer", r.Headers.WwwAuthenticate.ToString());
        foreach (var bad in new[] { "expired", "wrong issuer", "issuer differs by a trailing slash", "wrong audience", "missing subject", "empty subject", "signed by another key", "alg none", "HS256 token", "not valid yet (nbf in the future)", "audience list without ours", "key id the JWKS does not publish" })
            Assert.True(HttpStatusCode.Unauthorized == (await _http.SendAsync(Req(HttpMethod.Get, "/catalog/products", token: bad))).StatusCode, $"accepted: {bad}");
        Assert.Equal(HttpStatusCode.OK, (await _http.SendAsync(Req(HttpMethod.Get, "/catalog/products", token: "audience is a list that contains ours"))).StatusCode);

        r = await _http.SendAsync(Req(HttpMethod.Get, "/catalog/products", correlation: "abcd-1234-xyz"));
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
        Assert.Equal("abcd-1234-xyz", r.Headers.GetValues("X-Correlation-ID").Single());
        Assert.Equal("nosniff", r.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.False(r.Headers.Contains("Server"));

        // the route without the service prefix does not exist
        Assert.Equal(HttpStatusCode.NotFound, (await _http.SendAsync(Req(HttpMethod.Get, "/products"))).StatusCode);

        // authorization before the body: no products:write scope -> 403 even with a malformed body
        r = await _http.SendAsync(Req(HttpMethod.Delete, $"/catalog/products/{Guid.NewGuid()}"));
        Assert.Equal(HttpStatusCode.Forbidden, r.StatusCode);
        Assert.Equal("PSO_AUTH_FORBIDDEN", (string)(await Problem(r))["code"]!);

        r = await _http.SendAsync(Req(HttpMethod.Post, "/catalog/products", json: "{\"name\":\"\",\"price\":0}"));
        var p = await Problem(r);
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.Equal("PSO_VALIDATION_FAILED", (string)p["code"]!);
        Assert.Equal(["name", "price"], p["errors"]!.AsArray().Select(e => (string)e!["field"]!).Distinct().Order().ToArray());

        r = await _http.SendAsync(Req(HttpMethod.Post, "/catalog/products", json: "{bad"));
        Assert.Equal(HttpStatusCode.BadRequest, r.StatusCode);
        Assert.Equal("PSO_HTTP_INVALID_JSON", (string)(await Problem(r))["code"]!);

        r = await _http.SendAsync(Req(HttpMethod.Get, $"/catalog/products/{Guid.Empty}"));
        p = await Problem(r);
        Assert.Equal(HttpStatusCode.NotFound, r.StatusCode);
        Assert.Equal(["type", "title", "status", "detail", "instance", "code", "correlationId", "error"], p.Select(kv => kv.Key).ToArray());
        Assert.Equal($"/catalog/products/{Guid.Empty}", (string)p["instance"]!);

        Assert.Equal(HttpStatusCode.OK, (await _http.GetAsync("/catalog/products/status/public")).StatusCode);
        r = await _http.GetAsync("/catalog/products/crash/now");
        var body = await r.Content.ReadAsStringAsync();
        Assert.Equal(HttpStatusCode.InternalServerError, r.StatusCode);
        Assert.DoesNotContain("hunter2", body);
        Assert.Equal("PSO_INTERNAL_ERROR", (string)JsonNode.Parse(body)!["code"]!);

        // deny by default, like the Spring filter chain: an unknown path is 401 for an anonymous caller (nothing about the routes leaks), 404 otherwise
        r = await _http.GetAsync("/nothing/here");
        Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
        r = await _http.SendAsync(Req(HttpMethod.Get, "/nothing/here"));
        Assert.Equal(HttpStatusCode.NotFound, r.StatusCode);
        Assert.Equal("PSO_HTTP_NOT_FOUND", (string)(await Problem(r))["code"]!);

        r = await _http.SendAsync(Req(HttpMethod.Post, "/catalog/products", json: new string('x', 5000)));
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, r.StatusCode);
        Assert.Contains("pso_http_requests_total", await _http.GetStringAsync("/metrics"));
    }

    [Fact]
    public async Task OutboxCommitsWithTheDataAndIsRelayed()
    {
        var r = await _http.SendAsync(Req(HttpMethod.Post, "/catalog/products", json: "{\"name\":\"Desk\",\"price\":12.5}", correlation: "corr-outbox-1"));
        Assert.Equal(HttpStatusCode.Created, r.StatusCode);
        var adapter = (MemoryAdapter)_app.Services.GetRequiredService<DispatchRuntime>().Adapter;
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (adapter.Published.Count < 2 && DateTime.UtcNow < deadline) await Task.Delay(50);
        Assert.Equal(2, adapter.Published.Count);
        // the durable channel event was stored by the same SaveChanges and relayed as the channels.publish Dispatch event
        var live = Envelope.Parse(adapter.Published.Single(x => x.Item1 == "channels-events").Item2);
        Assert.Equal("channels.publish", live.Type);
        Assert.Equal("products", (string)live.Payload!["channel"]!);
        Assert.Equal("catalog", (string)live.Payload!["source"]!);
        var (channel, bytes, _) = adapter.Published.Single(x => x.Item1 == "catalog");
        var env = Envelope.Parse(bytes);
        Assert.Equal("catalog.product-created", env.Type);
        Assert.Equal("catalog", env.Source);
        Assert.Equal("corr-outbox-1", env.CorrelationId);
        Assert.Equal("12.50", (string)env.Payload!["price"]!);
        // the relay marks the rows published in its own transaction after the broker acknowledged the batch: wait for that commit
        OutboxMessage row;
        do
        {
            using var scope = _app.Services.CreateScope();
            row = scope.ServiceProvider.GetRequiredService<CatalogDb>().Set<OutboxMessage>().AsNoTracking().Single(x => x.Channel == "catalog");
            if (row.PublishedAt is null) await Task.Delay(50);
        } while (row.PublishedAt is null && DateTime.UtcNow < deadline.AddSeconds(10));
        Assert.NotNull(row.PublishedAt);
        Assert.Equal(env.Id, row.Id);
        Assert.Equal(DateTimeKind.Utc, row.CreatedAt.Kind);
    }

    [Fact]
    public void OutboxTimestampsAreWrittenAsUtcWallClockForTimestampWithoutTimeZone()
    {
        // Npgsql refuses a Kind=Utc DateTime for "timestamp without time zone" (the shared pso_outbox type): the mapping converts it
        using var scope = _app.Services.CreateScope();
        var entity = scope.ServiceProvider.GetRequiredService<CatalogDb>().Model.FindEntityType(typeof(OutboxMessage))!;
        var utc = new DateTime(2026, 11, 28, 17, 30, 0, DateTimeKind.Utc);
        foreach (var name in new[] { "CreatedAt", "NextAttemptAt", "PublishedAt", "FailedAt" })
        {
            var p = entity.FindProperty(name)!;
            Assert.Equal("timestamp without time zone", p.GetColumnType());
            var conv = p.GetValueConverter()!;
            var stored = (DateTime)conv.ConvertToProvider(utc)!;
            Assert.Equal(DateTimeKind.Unspecified, stored.Kind);
            Assert.Equal(utc.Ticks, stored.Ticks);
            Assert.Equal(DateTimeKind.Utc, ((DateTime)conv.ConvertFromProvider(stored)!).Kind);
        }
    }

    // ---- replaying rows the relay gave up on ---------------------------------------------------------------------------------------

    /// <summary>Stores an event through IPsoOutbox in the state the relay leaves it in (failed, or pending in backoff), in ONE SaveChanges, so the running relay never sees it earlier.</summary>
    private async Task<string> StoreAsync(string name, bool failed = false, bool backoff = false)
    {
        using var scope = _app.Services.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<CatalogDb>();
        var id = scope.ServiceProvider.GetRequiredService<IPsoOutbox>().Add("catalog.product-created", new { productId = Guid.NewGuid().ToString(), name, price = "1.00" });
        var row = db.ChangeTracker.Entries<OutboxMessage>().Single(e => e.Entity.Id == id).Entity;
        if (failed) { row.Attempts = 20; row.LastError = "BrokerUnreachableException"; row.FailedAt = DateTime.UtcNow; }
        if (backoff) { row.Attempts = 3; row.LastError = "BrokerUnreachableException"; row.NextAttemptAt = DateTime.UtcNow.AddHours(1); }
        await db.SaveChangesAsync();
        return id;
    }

    private Dictionary<string, (string Envelope, int Attempts, string? LastError, DateTime? PublishedAt, DateTime? FailedAt, DateTime CreatedAt, DateTime NextAttemptAt)> Rows()
    {
        using var scope = _app.Services.CreateScope();
        return scope.ServiceProvider.GetRequiredService<CatalogDb>().Set<OutboxMessage>().AsNoTracking().ToList()
            .ToDictionary(r => r.Id, r => (r.Envelope, r.Attempts, r.LastError, r.PublishedAt, r.FailedAt, r.CreatedAt, r.NextAttemptAt));
    }

    private async Task<bool> PublishedAsync(string id)
    {
        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (DateTime.UtcNow < deadline)
        {
            if (Rows()[id].PublishedAt is not null) return true;
            await Task.Delay(50);
        }
        return false;
    }

    private MemoryAdapter Broker => (MemoryAdapter)_app.Services.GetRequiredService<DispatchRuntime>().Adapter;

    private int SentCount(string id) => Broker.Published.Count(p => Envelope.Parse(p.Body).Id == id);

    /// <summary>A failed row, one published by the relay and one pending in backoff.</summary>
    private async Task<(string[] Failed, string Published, string Pending)> FailedRowsAsync(int n)
    {
        var failed = new string[n];
        for (var i = 0; i < n; i++) failed[i] = await StoreAsync($"failed {i}", failed: true);
        var published = await StoreAsync("published");
        Assert.True(await PublishedAsync(published));
        var pending = await StoreAsync("pending", backoff: true);
        return (failed, published, pending);
    }

    [Fact]
    public async Task AFailedOutboxRowIsReplayedAndPublishedOnceWithItsOriginalId()
    {
        var (failed, _, pending) = await FailedRowsAsync(1);
        using var scope = _app.Services.CreateScope();
        var admin = scope.ServiceProvider.GetRequiredService<IPsoOutboxAdmin>();
        var listed = await admin.FailedAsync();
        Assert.Equal([(failed[0], 20, (string?)"BrokerUnreachableException")], listed.Select(r => (r.Id, r.Attempts, r.LastError)));
        await Task.Delay(1500); // two relay polls: a failed row is never retried silently
        Assert.Equal(0, SentCount(failed[0]));
        var before = Rows();
        var result = await admin.ReplayFailedAsync();
        Assert.Equal(failed, result.Replayed);
        Assert.Empty(result.Skipped);
        Assert.True(await PublishedAsync(failed[0]), "the relay publishes the replayed row");
        var after = Rows();
        Assert.Equal((before[failed[0]].Envelope, before[failed[0]].CreatedAt), (after[failed[0]].Envelope, after[failed[0]].CreatedAt));
        Assert.Equal((0, (string?)null, (DateTime?)null), (after[failed[0]].Attempts, after[failed[0]].LastError, after[failed[0]].FailedAt));
        foreach (var id in before.Keys.Where(k => k != failed[0])) Assert.Equal(before[id], after[id]);
        await Task.Delay(1500);
        Assert.Equal(1, SentCount(failed[0]));
        Assert.Equal(0, SentCount(pending));
        Assert.Empty(await admin.FailedAsync());
    }

    [Fact]
    public async Task ReplayByIdTouchesOnlyThatRowAndRefusesRowsThatAreNotFailed()
    {
        var (failed, published, pending) = await FailedRowsAsync(2);
        using var scope = _app.Services.CreateScope();
        var admin = scope.ServiceProvider.GetRequiredService<IPsoOutboxAdmin>();
        var before = Rows();
        var result = await admin.ReplayFailedAsync([failed[1], published, pending, "no-such-id"]);
        Assert.Equal([failed[1]], result.Replayed);
        Assert.Equal(new[] { published, pending, "no-such-id" }.Order(StringComparer.Ordinal), result.Skipped);
        Assert.True(await PublishedAsync(failed[1]));
        var after = Rows();
        foreach (var id in before.Keys.Where(k => k != failed[1])) Assert.Equal(before[id], after[id]);
        Assert.Empty((await admin.ReplayFailedAsync([published])).Replayed);
        Assert.Equal(after, Rows());
        Assert.Equal(1, SentCount(published));
    }

    [Fact]
    public async Task TheOutboxCommandListsAndReplaysWithoutPrintingPayloads()
    {
        var (failed, published, _) = await FailedRowsAsync(2);
        Assert.Null(await _app.RunPsoOutboxCommandAsync([]));
        Assert.Null(await _app.RunPsoOutboxCommandAsync(["--urls", "http://+:8080"]));
        var o = new StringWriter();
        Assert.Equal(0, await _app.RunPsoOutboxCommandAsync(["pso:outbox", "failed"], o));
        Assert.Contains(failed[0], o.ToString());
        Assert.Contains("2 failed outbox event(s)", o.ToString());
        Assert.DoesNotContain("failed 0", o.ToString()); // ids, never payloads
        Assert.Equal(2, await _app.RunPsoOutboxCommandAsync(["pso:outbox", "replay"], new StringWriter()));
        Assert.Equal(2, await _app.RunPsoOutboxCommandAsync(["pso:outbox", "replay", "--all", "--id", failed[0]], new StringWriter()));
        Assert.Equal(2, Rows().Values.Count(r => r.FailedAt is not null));
        o = new StringWriter();
        Assert.Equal(1, await _app.RunPsoOutboxCommandAsync(["pso:outbox", "replay", "--id", failed[0], "--id", published], o));
        Assert.Contains($"replayed 1 failed outbox event(s): {failed[0]}", o.ToString());
        Assert.Contains(published, o.ToString());
        o = new StringWriter();
        Assert.Equal(0, await _app.RunPsoOutboxCommandAsync(["pso:outbox", "replay", "--all"], o));
        Assert.Contains($"replayed 1 failed outbox event(s): {failed[1]}", o.ToString());
        Assert.True(await PublishedAsync(failed[0]) && await PublishedAsync(failed[1]));
    }
}
