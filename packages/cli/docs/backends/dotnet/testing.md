---
title: ASP.NET Core testing
description: How a generated ASP.NET Core service is tested - xUnit v3 on Microsoft.Testing.Platform, WebApplicationFactory with the real PSO pipeline, the Pso.Testing library (TestIssuer, PsoAssert, TestDispatch) and how pso test runs and reports it.
order: 7
keywords: [xunit, xunit v3, Microsoft.Testing.Platform, WebApplicationFactory, Pso.Testing, TestIssuer, PsoAssert, TestDispatch, pso test, Trait, coverage]
related: [testing/overview, testing/libraries, testing/running, testing/generators, backends/dotnet/security, backends/dotnet/dispatch]
---
A generated service comes with a test project, `tests/Billing.Tests`, that uses the tools a .NET developer expects: xUnit v3 on Microsoft.Testing.Platform, `Microsoft.AspNetCore.Mvc.Testing` and SQLite in memory. On top of them, PSO adds one test-only library, `Pso.Testing`. It doesn't replace xUnit's `Assert`. It covers what is specific to PSO: a token issuer that the real JWT validation trusts, assertions on PSO problems, and the real Dispatch runtime without a broker.

## What is generated

```tree title="services/billing/tests/Billing.Tests"
Billing.Tests.csproj        # xunit.v3, Pso.Testing, Mvc.Testing, EF Core SQLite
HealthTests.cs              # every template: the service starts; an anonymous request gets a 401 problem
ProductContractTests.cs     # unit: the response mapping, no HTTP, no database
ProductsApiTests.cs         # the API through the real pipeline, on SQLite in memory
```

`global.json` selects Microsoft.Testing.Platform as the `dotnet test` runner, and the test project is an executable (`<OutputType>Exe</OutputType>`), as xUnit v3 requires.

## Run the tests

```bash
pso test --service billing
```

```text evidence="expected"
PSO Testing 0.3.0

Project:  billing
Runtime:  ASP.NET Core (xUnit v3)
Category: Unit
Runner:   xunit.v3 (Microsoft.Testing.Platform) in mcr.microsoft.com/dotnet/sdk:10.0.404-noble

PASS  Billing.Tests.HealthTests             2/2
PASS  Billing.Tests.ProductContractTests    2/2
PASS  Billing.Tests.ProductsApiTests        2/2

Results:
  Total:         6
  Passed:        6
  Failed:        0
  Skipped:       0
  Incomplete:    0
  Cancelled:     0

Status:   PASSED
Duration: 20.24 s
Run id:   20261220163006-c5285ad6
Exit code: 0
```

The duration and run id vary. The `Runner` line names the image when no .NET SDK 10 is installed. With one installed, the tests run on it and the line has no image. PSO runs `dotnet test -c Release` with a JUnit report and reads the report back, so the result looks the same as every other project's ([running tests](/testing/running)). Running `dotnet test` in the service folder works too; PSO adds nothing the project needs.

| `pso test` option | What PSO passes to `dotnet test` |
|---|---|
| `--type unit` (default) | `--filter-not-trait Category=integration` (and `contract`, `e2e`) |
| `--type integration` | `--filter-trait Category=integration` |
| `--filter Price` | `--filter-method *Price*` |
| `--failed` | `--filter-method` for each test that failed last time |
| `--coverage` | `--coverage --coverage-output-format cobertura` |
| `--watch` | not supported: run `dotnet watch test` in the project |

The ASP.NET Core API tests carry no trait, so they count as **unit** tests. They do run the whole pipeline, but on an in-memory SQLite database. A test that needs a real PostgreSQL or broker gets `[Trait("Category", "integration")]` and runs only with `--type integration` ([test categories](/testing/overview#test-categories)).

## The API test, piece by piece

`ProductsApiTests` boots the service with `WebApplicationFactory<Program>` (that is why `Program.cs` ends with `public partial class Program;`) and changes only three things:

```csharp title="tests/Billing.Tests/ProductsApiTests.cs (excerpt)"
private const string Issuer = "https://idp.test", Audience = "pso-api";
// PSO Testing: a test identity provider; the service's REAL JWT validation trusts its key (issuer, audience, lifetime, scopes checked)
private static readonly TestIssuer Idp = new(Issuer, Audience);
...
protected override void ConfigureWebHost(IWebHostBuilder builder)
{
    foreach (var (k, v) in new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "billing", ["PSO_SERVICE_PREFIX"] = "/billing", ["PSO_JWT_ISSUER"] = Issuer,
        ["PSO_JWT_AUDIENCE"] = Audience, ["PSO_JWT_JWKS_URI"] = "https://idp.test/jwks", ["PSO_JWT_ALGORITHMS"] = "ES256", ["PSO_LOG_FORMAT"] = "text", ["PSO_RATE_LIMIT_BURST"] = "1000" })
        Environment.SetEnvironmentVariable(k, v);
    builder.UseSetting("PSO_DB_MIGRATE", "false");
    builder.ConfigureServices(s =>
    {
        // EF Core 9+: the provider configuration is registered separately from the options; both go
        s.RemoveAll<DbContextOptions<BillingDbContext>>();
        s.RemoveAll<IDbContextOptionsConfiguration<BillingDbContext>>();
        _db.Open();
        s.AddDbContext<BillingDbContext>(o => o.UseSqlite(_db));
        Idp.Trust(s);
    });
}
```

1. **The PSO environment** is set with `Environment.SetEnvironmentVariable`, because `AddPso()` reads process variables, not `IConfiguration`. Validation runs as in production. The variables are process-wide, so keep the values identical in every test class of the project.
2. **The database** is replaced with SQLite in memory, and the schema comes from `EnsureCreated()`. `PSO_DB_MIGRATE=false` stops the start-up migration, which targets PostgreSQL.
3. **The identity provider** is `TestIssuer`. `Idp.Trust(s)` makes its in-memory ES256 key the only signing key of the service's JWT validation. Nothing is downloaded, and the issuer, audience, lifetime and scopes are still checked. `Idp.Token("tester", scopes)` signs a token.

Everything else is the production pipeline. That's why the generated test can assert a `401` with `application/problem+json`, a `403` for a missing scope and `PSO_VALIDATION_FAILED` with field names.

## Pso.Testing

| API | Use |
|---|---|
| `new TestIssuer(issuer, audience)`, `.Trust(services)`, `.Token(sub, scopes, roles, lifetime, claims)`, `.Bearer(sub, scopes)` | tokens the real validation accepts; a negative `lifetime` gives an expired token. It refuses to run when `PSO_ENV` or `ASPNETCORE_ENVIRONMENT` is `production` |
| `PsoAssert.Equivalent(expected, actual)` | deep comparison as JSON; the failure lists every differing path (`$.items[2].price`) |
| `PsoAssert.Matches(expected, actual)` | only the properties of `expected` (an anonymous object is fine) |
| `PsoAssert.ResponseAsync(response, status, json?)` | status and, optionally, body; returns the parsed body |
| `PsoAssert.ProblemAsync(response, status, code?)` | an RFC 9457 problem: content type, `type`, `title`, `status`, and the PSO `code` |
| `PsoAssert.Throws<T>` / `ThrowsAsync<T>` | the exception, returned for further checks |
| `TestDispatch.From(services)` | the published events of a host that runs Dispatch on the `memory` provider |

A failed PSO assertion carries structured differences that `pso test` and Studio display, and values under sensitive-looking keys are redacted ([diagnostics](/testing/diagnostics)). A unit test written with it:

```csharp title="tests/Billing.Tests/ProductContractTests.cs (excerpt)"
[Fact]
public void TheResponseCarriesTheContractFieldsWithAnExactPrice()
{
    var response = ProductResponse.Of(Sample());
    PsoAssert.Matches(new { sku = "KB-100", name = "Keyboard", price = "49.90", active = true }, response);
}
```

A problem assertion, added to `ProductsApiTests` (where `Req` builds a request with a token for the given scopes):

```csharp title="tests/Billing.Tests/ProductsApiTests.cs (your addition)"
[Fact]
public async Task AnUnknownProductIsAProblem()
{
    // Arrange
    var request = Req(HttpMethod.Get, $"/products/{Guid.NewGuid()}", null, "products:read");
    // Act
    var response = await _http.SendAsync(request);
    // Assert
    await PsoAssert.ProblemAsync(response, HttpStatusCode.NotFound, "PSO_HTTP_NOT_FOUND");
}
```

## Testing Dispatch

Run the service's real Dispatch runtime in the test host, with its declarations, schemas and envelope, on the in-process `memory` provider. Then assert what was published:

```csharp title="tests/Billing.Tests/InvoiceEventsTests.cs"
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Pso.Dispatch;
using Pso.Testing;
using Xunit;

namespace Billing.Tests;

public sealed class InvoiceEventsTests
{
    [Fact]
    public async Task IssuingAnInvoicePublishesTheEvent()
    {
        // Arrange: the same PSO variables as ProductsApiTests, plus the memory provider
        Environment.SetEnvironmentVariable("PSO_DISPATCH_ENABLED", "true");
        Environment.SetEnvironmentVariable("PSO_DISPATCH_PROVIDER", "memory");
        await using var app = new ProductsApiTests.App();
        var dispatch = app.Services.GetRequiredService<IPsoDispatch>();
        var orderId = Guid.NewGuid().ToString();
        // Act
        await dispatch.PublishAsync("invoices.issued",
            new { invoiceId = "inv-1", orderId, total = 12.5m });
        // Assert
        TestDispatch.From(app.Services).AssertPublished("invoices.issued", new { orderId });
    }
}
```

In a real test, the Act step calls your service or endpoint rather than `PublishAsync` directly. `AssertPublished(type, payload, times)` compares only the payload properties you give, and `AssertNothingPublished(type)` checks the negative case. Because the variables are process-wide, put Dispatch tests in a test class whose factory sets the same values for every test, so the other test classes don't run with Dispatch unexpectedly enabled. Broker behaviour (Redis, RabbitMQ, Kafka) belongs to integration tests.

## Generating a test

```bash
pso make:test ProductService --service billing
pso make:test ProductsController --service billing --type integration
```

The generator finds the class under `src/` and writes `tests/Billing.Tests/<Name>Tests.cs` with one pending scenario per public method, as `[Fact(Skip = "incomplete: ...")]`. `pso test` reports these as *incomplete*, never as passed ([generators](/testing/generators)). `--type integration` adds `[Trait("Category", "integration")]`. A project created before the testing library existed gets `Pso.Testing` with `pso testing:install` ([installation](/testing/installation)).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| every request answers `401` in a test | `Idp.Trust(s)` is missing, or the token's issuer or audience differs from `PSO_JWT_ISSUER` / `PSO_JWT_AUDIENCE` |
| `invalid PSO configuration` when the factory starts | a variable set by another test class conflicts, or one is missing; the variables are per process |
| `TestDispatch needs the in-process adapter` | the host was not started with `PSO_DISPATCH_ENABLED=true` and `PSO_DISPATCH_PROVIDER=memory` |
| `TestIssuer is a test utility and refuses to run in a production process` | `PSO_ENV` or `ASPNETCORE_ENVIRONMENT` is `production` in the test environment |
| `no such table: products` | the test didn't call `CreateSchema()` (`EnsureCreated`) before its first request |

## Next steps

- [PSO testing libraries](/testing/libraries): the same capabilities in every language
- [Running tests](/testing/running): reports, history and CI
