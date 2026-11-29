using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;
using Xunit;
using {{Name}}.Data;

namespace {{Name}}.Tests;

/// <summary>The products API end to end through the real pipeline (security, validation, problems), on SQLite instead of PostgreSQL.</summary>
public sealed class ProductsApiTests : IClassFixture<ProductsApiTests.App>
{
    private const string Issuer = "https://idp.test", Audience = "pso-api";
    private static readonly ECDsa Key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    private static readonly ECDsaSecurityKey Signing = new(Key) { KeyId = "test-1" };
    private readonly HttpClient _http;

    public sealed class App : WebApplicationFactory<Program>
    {
        private readonly SqliteConnection _db = new("Data Source=:memory:");

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            foreach (var (k, v) in new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "{{name}}", ["PSO_SERVICE_PREFIX"] = "{{prefix}}", ["PSO_JWT_ISSUER"] = Issuer,
                ["PSO_JWT_AUDIENCE"] = Audience, ["PSO_JWT_JWKS_URI"] = "https://idp.test/jwks", ["PSO_JWT_ALGORITHMS"] = "ES256", ["PSO_LOG_FORMAT"] = "text", ["PSO_RATE_LIMIT_BURST"] = "1000" })
                Environment.SetEnvironmentVariable(k, v);
            builder.UseSetting("PSO_DB_MIGRATE", "false");
            builder.ConfigureServices(s =>
            {
                // EF Core 9+: the provider configuration is registered separately from the options; both go
                s.RemoveAll<DbContextOptions<{{Name}}DbContext>>();
                s.RemoveAll<IDbContextOptionsConfiguration<{{Name}}DbContext>>();
                _db.Open();
                s.AddDbContext<{{Name}}DbContext>(o => o.UseSqlite(_db));
                var oidc = new OpenIdConnectConfiguration();
                oidc.SigningKeys.Add(Signing);
                s.PostConfigure<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme, o => o.ConfigurationManager = new StaticConfigurationManager<OpenIdConnectConfiguration>(oidc));
            });
        }

        public void CreateSchema()
        {
            using var scope = Services.CreateScope();
            scope.ServiceProvider.GetRequiredService<{{Name}}DbContext>().Database.EnsureCreated();
        }

        protected override void Dispose(bool disposing) { base.Dispose(disposing); _db.Dispose(); }
    }

    public ProductsApiTests(App app)
    {
        _http = app.CreateClient();
        app.CreateSchema();
    }

    private static string Token(params string[] scopes) => new JsonWebTokenHandler().CreateToken(new SecurityTokenDescriptor
    {
        Issuer = Issuer, Audience = Audience, Expires = DateTime.UtcNow.AddMinutes(5), SigningCredentials = new SigningCredentials(Signing, SecurityAlgorithms.EcdsaSha256),
        Claims = new Dictionary<string, object> { ["sub"] = "tester", ["scope"] = string.Join(' ', scopes) },
    });

    private HttpRequestMessage Req(HttpMethod m, string path, object? body = null, params string[] scopes)
    {
        var r = new HttpRequestMessage(m, "{{prefix}}" + path);
        if (scopes.Length > 0) r.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Token(scopes));
        if (body is not null) r.Content = JsonContent.Create(body);
        return r;
    }

    [Fact]
    public async Task CrudLifecycle()
    {
        var created = await _http.SendAsync(Req(HttpMethod.Post, "/products", new { sku = "KB-100", name = " Keyboard ", price = "49.90" }, "products:write"));
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        var p = JsonNode.Parse(await created.Content.ReadAsStringAsync())!;
        Assert.Equal("Keyboard", (string)p["name"]!);
        Assert.Equal("49.90", (string)p["price"]!);
        Assert.True((bool)p["active"]!);
        Assert.EndsWith("Z", (string)p["createdAt"]!);
        Assert.Null(p["version"]);
        var id = (string)p["id"]!;
        Assert.EndsWith($"/products/{id}", created.Headers.Location!.ToString());

        var dup = await _http.SendAsync(Req(HttpMethod.Post, "/products", new { sku = "KB-100", name = "Other", price = 1 }, "products:write"));
        Assert.Equal(HttpStatusCode.Conflict, dup.StatusCode);
        Assert.Equal("PSO_HTTP_CONFLICT", (string)JsonNode.Parse(await dup.Content.ReadAsStringAsync())!["code"]!);

        var page = JsonNode.Parse(await (await _http.SendAsync(Req(HttpMethod.Get, "/products?name=keyb&size=10", null, "products:read"))).Content.ReadAsStringAsync())!;
        Assert.Equal(1, (int)page["totalItems"]!);
        var put = await _http.SendAsync(Req(HttpMethod.Put, $"/products/{id}", new { sku = "KB-100", name = "Keyboard 2", price = "59.00", active = false }, "products:write"));
        Assert.Equal("59.00", (string)JsonNode.Parse(await put.Content.ReadAsStringAsync())!["price"]!);
        Assert.Equal(HttpStatusCode.NoContent, (await _http.SendAsync(Req(HttpMethod.Delete, $"/products/{id}", null, "products:write"))).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _http.SendAsync(Req(HttpMethod.Get, $"/products/{id}", null, "products:read"))).StatusCode);
    }

    [Fact]
    public async Task SecurityAndValidationSpeakTheProblemStandard()
    {
        var anon = await _http.SendAsync(Req(HttpMethod.Get, "/products"));
        Assert.Equal(HttpStatusCode.Unauthorized, anon.StatusCode);
        Assert.Equal("application/problem+json", anon.Content.Headers.ContentType?.MediaType);
        Assert.Equal(HttpStatusCode.Forbidden, (await _http.SendAsync(Req(HttpMethod.Post, "/products", new { }, "products:read"))).StatusCode);
        var bad = await _http.SendAsync(Req(HttpMethod.Post, "/products", new { sku = "x", name = "", price = -1 }, "products:write"));
        var body = JsonNode.Parse(await bad.Content.ReadAsStringAsync())!;
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
        Assert.Equal("PSO_VALIDATION_FAILED", (string)body["code"]!);
        Assert.Equal(["name", "price", "sku"], body["errors"]!.AsArray().Select(e => (string)e!["field"]!).Distinct().Order().ToArray());
        var sort = await _http.SendAsync(Req(HttpMethod.Get, "/products?sort=version", null, "products:read"));
        Assert.Equal(HttpStatusCode.BadRequest, sort.StatusCode);
        Assert.StartsWith("sort must be one of", (string)JsonNode.Parse(await sort.Content.ReadAsStringAsync())!["detail"]!);
    }
}
