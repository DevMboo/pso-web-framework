---
title: PSO testing libraries
description: The PSO testing library of each language (Java pso-test, .NET Pso.Testing, PHP pso/testing, Python pso-testing, TypeScript @pso/testing) - structured assertions, RFC 9457 problems, the test identity provider, the in-memory Dispatch, logs, contracts and pending scenarios - with an example per runtime.
order: 4
status: implemented
keywords: [pso-test, Pso.Testing, pso/testing, pso-testing, "@pso/testing", assertions, diff, problem details, TestIssuer, TestDispatch, pending, redaction]
related: [testing/overview, testing/frontend, testing/diagnostics, testing/generators]
---
Each language has one PSO testing library, published the way that ecosystem expects and declared as a test dependency only. The libraries complement the native tools; they never wrap them. Use AssertJ, xUnit's `Assert`, PHPUnit's assertions, plain `assert` and `node:assert` for everything those already do well.

| Language | Package | Installed by |
|---|---|---|
| Java (Spring Boot) | `com.pso:pso-test` (Maven, scope `test`) | templates, `pso testing:install` |
| C# (ASP.NET Core) | `Pso.Testing` (NuGet, test project) | templates, `pso testing:install` |
| PHP (Laravel) | `pso/testing` (Composer, `require-dev`) | templates, `pso testing:install` |
| Python (FastAPI, Django) | `pso-testing` (wheel, `dev` group; pytest plugin `pso`) | templates, `pso testing:install` |
| TypeScript (orchestrator, frontends) | `@pso/testing` (npm, `devDependencies`) | templates, `pso testing:install` |

## What every library provides

| Capability | Java | C# | PHP | Python | TypeScript |
|---|---|---|---|---|---|
| Structure comparison with a path for every difference | `PsoAssert.assertStructure` | `PsoAssert.Equivalent` | `assertStructure` | `assert_equals` | `assertEquals` |
| Partial match (only the expected properties) | `assertMatches` | `Matches` | `assertMatchesShape` | `assert_matches` | `assertMatches` |
| RFC 9457 problem assertion | `assertProblem` | `ProblemAsync` | `assertProblem` | `assert_problem` | `assertProblem` (`/http`) |
| HTTP response assertion | AssertJ / MockMvc | `ResponseAsync` | Laravel `assertJson` | `assert_response` | `assertResponse` (`/http`) |
| Test identity provider (ES256, refuses production) | `PsoTestJwt` | `TestIssuer.Trust(services)` | `TestIssuer->trust($app)` | `TestIssuer.trust(service)` | `TestIssuer`, `createTestSecurity` (`/security`, `/http`) |
| In-memory Dispatch (the real runtime on a memory adapter) | Spring test slice | `TestDispatch.From(sp)` | `TestDispatch::install($app)` | `TestDispatch` | `TestDispatch` (`/dispatch`) |
| Captured logs | Spring `OutputCaptureExtension` | `ILogger` test sinks | Laravel `Log::spy` | `LogCapture` | `LogCapture` (`/observability`) |
| Contract assertions on schemas | - | - | - | - | `assertSchema`, `assertCompatible` (`/contracts`) |
| Upstream (service discovery) double | Spring `@MockitoBean` | `WebApplicationFactory` | Laravel `Http::fake` | `respx`/`httpx` mocks | `fakeUpstreams()` (`/http`) |
| Pending scenario (reported incomplete) | `PsoAssert.pending` | `[Fact(Skip = "incomplete: ...")]` | `$this->pending(...)` | `pending(...)` | `pending(t, ...)` |
| Category markers | `@IntegrationTest`, `@ContractTest`, `@EndToEndTest` | `[Trait("Category", "...")]` | `#[Group('...')]` | `@pytest.mark.integration` | `*.integration.test.ts` |

Every PSO assertion failure carries a structured payload (expected, actual, and each differing path with its kind: changed, missing, unexpected, type) that `pso test` and Studio display. Values under a key that looks sensitive (password, secret, token, authorization, api key, private key, cookie) are never shown.

## The same test in each backend

Each library fits its runner and its framework's own test client. The example asks for a product that does not exist (or, in Laravel,
creates a duplicate) and asserts the RFC 9457 problem the service answers. The examples follow the backend you chose at the top of the
page; the tabs show the others.

```java tech="spring" title="src/test/java/com/pso/catalog/application/rest/ProductProblemTests.java"
@Test
void anUnknownProductIsAProblem() throws Exception {
    // Arrange
    var request = get("/catalog/products/{id}", UUID.randomUUID()).header("Authorization", "Bearer " + jwt.token("tester", List.of("catalog:read"), List.of()));
    // Act
    var response = mvc.perform(request).andReturn().getResponse();
    // Assert
    PsoAssert.assertProblem(response.getStatus(), response.getContentType(), response.getContentAsString(), 404, "PSO_HTTP_NOT_FOUND");
}
```

```csharp tech="dotnet" title="tests/Billing.Tests/ProductsApiTests.cs"
[Fact]
public async Task AnUnknownProductIsAProblem()
{
    // Arrange
    using var request = new HttpRequestMessage(HttpMethod.Get, $"/billing/products/{Guid.NewGuid()}");
    request.Headers.Authorization = new("Bearer", Idp.Token("tester", ["billing:read"]));
    // Act
    var response = await _http.SendAsync(request);
    // Assert
    await PsoAssert.ProblemAsync(response, HttpStatusCode.NotFound, "PSO_HTTP_NOT_FOUND");
}
```

```php tech="laravel" title="tests/Feature/ProductApiTest.php"
public function testADuplicateSkuIsAConflict(): void
{
    // Arrange
    $headers = self::$idp->headers('tester', ['inventory:write']);
    $this->postJson('/inventory/products', ['sku' => 'KB-1', 'name' => 'Keyboard', 'price' => '49.90'], $headers);
    // Act
    $response = $this->postJson('/inventory/products', ['sku' => 'KB-1', 'name' => 'Other', 'price' => '1.00'], $headers);
    // Assert
    $this->assertProblem($response, 409, 'PSO_CONFLICT');
}
```

```python tech="fastapi" title="tests/test_products.py"
def test_an_unknown_product_is_a_problem(client) -> None:
    # Arrange
    headers = IDP.headers("tester", scopes=["intelligence:read"])
    # Act
    response = client.get(f"/intelligence/products/{uuid4()}", headers=headers)
    # Assert
    assert_problem(response, status=404, code="PSO_HTTP_NOT_FOUND")
```

```python tech="django" title="products/tests/test_api.py"
@pytest.mark.django_db
def test_an_unknown_product_is_a_problem(client) -> None:
    # Arrange
    headers = IDP.django_headers("tester", scopes=["products:read"])
    # Act
    response = client.get(f"{BASE}/{uuid4()}", **headers)
    # Assert
    assert_problem(response, status=404, code="PSO_HTTP_NOT_FOUND")
```

The Python libraries are one package for both frameworks: `IDP.headers` builds the headers of an HTTP client (FastAPI's `TestClient`),
`IDP.django_headers` the `HTTP_*` keyword arguments of Django's test client.

The `pso` pytest plugin is registered by the wheel: it declares the `integration`, `contract` and `e2e` markers and adds the structured comparison to pytest's own `assert a == b` failures.

## TypeScript

```typescript title="tests/products/product.provider.test.ts"
test("a 404 from the catalog service becomes an HttpError", async () => {
  // Arrange
  const upstream = fakeUpstreams().on("catalog", "GET", "/products/p-1").problem(404, { code: "PSO_HTTP_NOT_FOUND", title: "Not Found" });
  const provider = new ProductProvider(upstream.asClient());
  // Act
  const error = await provider.find("p-1").catch((e: unknown) => e);
  // Assert
  assertUpstreamError(error, { service: "catalog", status: 404 });
  upstream.assertCalled("catalog", "GET", "/products/p-1");
});
```

## Limits and what is not provided

- **Database and outbox**: PSO adds no database utility. Unit tests use an in-process store (SQLite in memory in the .NET and Laravel templates); integration tests use real infrastructure with the ecosystem's tools (Testcontainers, Docker Compose). The outbox is tested through the in-memory Dispatch, which receives what the outbox relays.
- **Discovery**: the orchestrator's `fakeUpstreams()` replaces the discovery-based upstream client; the other runtimes use their own HTTP doubles.
- Contract assertions on schemas exist in the TypeScript library only; the other runtimes check event declarations with `pso make:test <event> --type contract` ([Generators](/testing/generators)).
- The test identity provider refuses to start in a production process: `PSO_ENV=production` in every language, plus `NODE_ENV` (TypeScript), `DJANGO_ENV` (Python), `APP_ENV` (PHP), `ASPNETCORE_ENVIRONMENT` (C#) or an active Spring profile named `production` (Java). `PSO_TESTING_FORBIDDEN=1` forbids it anywhere. The libraries are never production dependencies.
