using System.Net;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Xunit;
using {{Name}}.Data;

namespace {{Name}}.Tests;

/// <summary>The service starts with its PSO configuration and answers through the PSO pipeline (kept by every template).</summary>
public sealed class HealthTests : IClassFixture<HealthTests.App>
{
    private readonly HttpClient _http;

    public sealed class App : WebApplicationFactory<Program>
    {
        private readonly SqliteConnection _db = new("Data Source=:memory:");

        protected override void ConfigureWebHost(IWebHostBuilder builder)
        {
            foreach (var (k, v) in new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "{{name}}", ["PSO_SERVICE_PREFIX"] = "{{prefix}}", ["PSO_JWT_ISSUER"] = "https://idp.test",
                ["PSO_JWT_AUDIENCE"] = "pso-api", ["PSO_JWT_JWKS_URI"] = "https://idp.test/jwks", ["PSO_JWT_ALGORITHMS"] = "ES256", ["PSO_LOG_FORMAT"] = "text" })
                Environment.SetEnvironmentVariable(k, v);
            builder.UseSetting("PSO_DB_MIGRATE", "false");
            builder.ConfigureServices(s =>
            {
                s.RemoveAll<DbContextOptions<{{Name}}DbContext>>();
                s.RemoveAll<IDbContextOptionsConfiguration<{{Name}}DbContext>>();
                _db.Open();
                s.AddDbContext<{{Name}}DbContext>(o => o.UseSqlite(_db));
            });
        }

        protected override void Dispose(bool disposing) { base.Dispose(disposing); _db.Dispose(); }
    }

    public HealthTests(App app) => _http = app.CreateClient();

    [Fact]
    public async Task TheServiceIsAlive()
    {
        var r = await _http.GetAsync("/health/live");
        Assert.Equal(HttpStatusCode.OK, r.StatusCode);
    }

    [Fact]
    public async Task AnAnonymousRequestIsRefusedWithAProblem()
    {
        // every endpoint requires a token unless it allows anonymous access: the refusal speaks the problem standard
        var r = await _http.GetAsync("{{prefix}}/no-such-resource");
        Assert.Equal(HttpStatusCode.Unauthorized, r.StatusCode);
        Assert.Equal("application/problem+json", r.Content.Headers.ContentType?.MediaType);
    }
}
