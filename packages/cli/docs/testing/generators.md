---
title: Generating tests with pso make:test
description: pso make:test writes a native, compilable test of an existing component (a class, a function, a frontend component) or of a declared Dispatch event, in the place and syntax of its project, with Arrange/Act/Assert and pending scenarios that are never counted as passed.
order: 6
status: implemented
keywords: [make:test, generator, pending, incomplete, aaa, contract, integration, junit, xunit, phpunit, pytest, node:test]
related: [testing/overview, testing/libraries, testing/running]
---
`pso make:test` writes the skeleton of a test for something that already exists in a project. It finds the component, writes the test where the project's runner looks for it, with the imports and the category marker of that ecosystem, and leaves each scenario **pending**: the generator does not know your business rules and does not pretend to. `pso test` reports pending scenarios as *incomplete* until you write them.

```bash
pso make:test ProductService --service catalog                       # unit test (default)
pso make:test ProductService --service catalog --type integration    # a Spring Boot test with @IntegrationTest
pso make:test ProductsController --service billing
pso make:test page_of --service reports                              # a Python function
pso make:test ProductService --orchestrator gateway
pso make:test DetailPage --mei mei-catalog                           # a Vue component
pso make:test stock.reserved --service intel --type contract         # a declared Dispatch event
pso make:test ProductService --service catalog --dry-run
```

## Where the test goes

| Project | Component searched in | Test written to |
|---|---|---|
| Spring Boot | `src/main/java` (class, record, interface, enum) | `src/test/java/<package>/<Name>Tests.java` (`<Name>IntegrationTests.java` for `--type integration`) |
| ASP.NET Core | `src/` | `tests/<TestProject>/<Name>Tests.cs` |
| Laravel | `app/` | `tests/Unit/<Name>Test.php`, or `tests/Feature/` for the other categories |
| FastAPI | `app/` (class or function) | `tests/test_<name>.py` |
| Django | the project's apps | `<app>/tests/test_<name>.py` |
| Orchestrator | `src/` (exported class or function) | `tests/<name>.test.ts`, `tests/<name>.integration.test.ts`, ... |
| FEI, MEI | `src/` (React and Angular components, `.vue` files) | `test/<name>.test.ts` with the PSO harness of the framework |

A class gets one pending scenario per public method; a function or a component gets one. The category is written the native way: `@IntegrationTest` / `@ContractTest` / `@EndToEndTest` (Java), `[Trait("Category", "integration")]` (C#), `#[Group('integration')]` (PHP), `@pytest.mark.integration` (Python), the file suffix (TypeScript).

## What a generated test looks like

```java tech="spring" title="src/test/java/com/pso/catalog/application/service/ProductServiceTests.java"
class ProductServiceTests {

    @Test
    void create() {
        // Arrange: a ProductService with test doubles for its collaborators
        // Act: call create
        // Assert: PsoAssert.assertStructure(expected, actual)
        pending("write the scenario of ProductService.create");
    }
}
```

```csharp tech="dotnet" title="tests/Billing.Tests/ProductServiceTests.cs"
public sealed class ProductServiceTests
{
    [Fact(Skip = "incomplete: write the scenario of ProductService.CreateAsync")]
    public void CreateAsync()
    {
        // Arrange: a ProductService with test doubles for its collaborators
        // Act: call CreateAsync
        // Assert: PsoAssert.Equivalent(expected, actual)
        _ = typeof(ProductService);
    }
}
```

```php tech="laravel" title="tests/Unit/ProductServiceTest.php"
class ProductServiceTest extends TestCase
{
    use PsoAssertions;

    public function testCreate(): void
    {
        // Arrange: a ProductService with test doubles for its collaborators
        // Act: call create
        // Assert: $this->assertStructure($expected, $actual)
        $this->assertTrue(class_exists(ProductService::class), 'ProductService is autoloadable');
        $this->pending('write the scenario of ProductService.create');
    }
}
```

```python tech="fastapi" title="tests/test_product_service.py"
from pso_testing import pending

from app.services.product_service import ProductService


def test_create() -> None:
    # Arrange: a ProductService with test doubles for its collaborators
    # Act: call ProductService.create
    # Assert: assert_equals(actual, expected)
    assert ProductService is not None
    pending("write the scenario of ProductService.create")
```

```python tech="django" title="products/tests/test_create.py"
from pso_testing import pending

from products.services import create


def test_create() -> None:
    # Arrange: the input of create
    # Act: call create
    # Assert: assert_equals(actual, expected)
    assert create is not None
    pending("write the scenarios of create")
```

And what `pso test` says about it:

```text evidence="verified"
TODO  com.pso.catalog.application.service.ProductServiceTests    0/5

5 incomplete (pending) test(s), not counted as passed:
  com.pso.catalog.application.service.ProductServiceTests.create  incomplete: write the scenario of ProductService.create
```

## Contract tests of Dispatch events

With `--type contract` and a dotted event name, the generator writes a test that **really checks** something: the event is declared in the service's Dispatch declaration and declares a payload schema. The payload examples your consumers rely on are left pending. This is generated for Spring Boot, FastAPI and Django services; for the other runtimes, use `pso make:test <Component> --type contract`.

## Common mistakes

- `No component named "X"`: the name is case-sensitive and must be declared in the project's sources (tests are not searched). The message says which folders were searched.
- `"X" is ambiguous`: two declarations have that name; the message lists both files. Rename one, or test it by another name.
- An existing test file is never replaced: it is reported `unchanged` when identical, `conflict` when it differs, and nothing is written. `--force` overwrites it; use it only for a generated file you have not edited.
- `The event "x.y" is not declared`: declare it first with `pso make:dispatch-event`.
- `--type e2e` on a frontend component writes a harness test and says so: browser end-to-end tests run against a deployed stack.
