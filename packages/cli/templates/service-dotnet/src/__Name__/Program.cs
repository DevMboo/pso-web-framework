using Microsoft.EntityFrameworkCore;
using Pso;
using Pso.EntityFrameworkCore;
using {{Name}}.Data;
using {{Name}}.Services; // pso:crud

var builder = WebApplication.CreateBuilder(args);

// PSO: configuration from the PSO environment, Kestrel TLS / mutual TLS, JWT validation and deny-by-default authorization, RFC 9457
// problems, the redacted JSON log, rate limiting, service clients, health checks and (when enabled) PSO Dispatch as a hosted service.
var pso = builder.AddPso();
// pso:dispatch-provider (pso dispatch:install adds the provider of the workspace here, e.g. pso.AddRedisDispatch();)

builder.Services.AddDbContext<{{Name}}DbContext>(o => o.UseNpgsql(pso.Settings.Database.ConnectionString));
pso.AddPsoDatabase<{{Name}}DbContext>();
builder.Services.AddScoped<ProductService>(); // pso:crud
builder.Services.AddControllers();

var app = builder.Build();
app.UsePso();
app.MapPsoGroup().MapControllers(); // every endpoint under the service prefix (PSO_SERVICE_PREFIX)

// schema changes are EF Core migrations (dotnet ef migrations add <Name>); the service applies the pending ones when it starts
if (app.Configuration["PSO_DB_MIGRATE"] != "false")
{
    using var scope = app.Services.CreateScope();
    await scope.ServiceProvider.GetRequiredService<{{Name}}DbContext>().Database.MigrateAsync();
}

await app.RunAsync();

/// <summary>The entry point type, visible to the integration tests (WebApplicationFactory).</summary>
public partial class Program;
