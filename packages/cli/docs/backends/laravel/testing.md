---
title: Testing Laravel services
description: PHPUnit in a Laravel service, the pso/testing library (PsoAssertions, TestIssuer, TestDispatch), the generated tests and how pso test runs, groups and reports them.
order: 7
keywords: [laravel, phpunit, pso test, pso/testing, PsoAssertions, TestIssuer, TestDispatch, make:test, coverage, junit]
related: [testing/overview, testing/running, testing/libraries, testing/generators, backends/laravel/security, backends/laravel/dispatch]
---
A Laravel service is tested with **PHPUnit**, the way Laravel developers already test: feature tests drive the real HTTP pipeline through Laravel's test client, and unit tests call classes directly. PSO adds a test-only Composer package, `pso/testing`, and a common front end, `pso test`, which runs PHPUnit, reads its JUnit report and shows the results next to the other projects of the workspace ([running tests](/testing/running)).

The important design choice is that tests exercise the **real** security code. `TestIssuer` signs tokens with a key it creates in memory and makes the service's own `JwtVerifier` trust that key. The issuer, audience, expiry, scopes and roles are still checked as in production, so a test that passes proves the route is protected the way you think.

## What is generated

```tree title="services/billing/tests"
TestCase.php                    # generated: Laravel's base test case
Feature/HealthTest.php          # generated, every template: the service starts and answers
Feature/ProductApiTest.php      # generated: CRUD, security and validation over HTTP
Unit/ProductRulesTest.php       # generated: ProductRequest's rules with Laravel's validator
```

`phpunit.xml` gives the tests their own environment: SQLite in memory instead of PostgreSQL, an `array` cache, the service's name and prefix, JWT settings that match `TestIssuer`'s defaults and a high rate-limit burst.

```xml title="phpunit.xml"
<?xml version="1.0" encoding="UTF-8"?>
<phpunit xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="vendor/phpunit/phpunit/phpunit.xsd" bootstrap="vendor/autoload.php" colors="true">
  <testsuites>
    <testsuite name="Unit"><directory>tests/Unit</directory></testsuite>
    <testsuite name="Feature"><directory>tests/Feature</directory></testsuite>
  </testsuites>
  <!-- coverage of pso test with coverage: the application code (needs pcov or Xdebug, which the PSO PHP toolchain image has) -->
  <source><include><directory>app</directory></include></source>
  <php>
    <env name="APP_ENV" value="testing"/>
    <env name="DB_CONNECTION" value="sqlite"/>
    <env name="DB_DATABASE" value=":memory:"/>
    <env name="CACHE_STORE" value="array"/>
    <env name="PSO_SERVICE_NAME" value="billing"/>
    <env name="PSO_SERVICE_PREFIX" value="/billing"/>
    <env name="PSO_JWT_ISSUER" value="https://idp.test"/>
    <env name="PSO_JWT_AUDIENCE" value="pso-api"/>
    <env name="PSO_JWT_JWKS_URI" value="https://idp.test/jwks"/>
    <env name="PSO_JWT_ALGORITHMS" value="ES256"/>
    <env name="PSO_RATE_LIMIT_BURST" value="1000"/>
  </php>
</phpunit>
```

The feature test shows the three tools together. It is worth reading before you write your own:

```php title="tests/Feature/ProductApiTest.php"
...
class ProductApiTest extends TestCase
{
    use RefreshDatabase;
    use PsoAssertions;

    // PSO Testing: a test identity provider; the service's REAL JWT verifier trusts its key (issuer, audience, expiry, scopes checked)
    private static ?TestIssuer $idp = null;

    protected function setUp(): void
    {
        parent::setUp();
        self::$idp ??= new TestIssuer('https://idp.test', 'pso-api');
        self::$idp->trust($this->app);
    }

    private function auth(string ...$scopes): array
    {
        return self::$idp->headers('tester', $scopes);
    }
...
    public function testSecurityAndValidationSpeakTheProblemStandard(): void
    {
        $base = '/billing/products';
        $this->getJson($base)->assertUnauthorized()->assertHeader('Content-Type', 'application/problem+json');
        $this->postJson($base, [], $this->auth('products:read'))->assertForbidden();
...
```

## The pso/testing library

| Tool | Use |
|---|---|
| `PsoAssertions` (a trait) | `assertStructure($expected, $actual)`: deep, strict equality that lists every differing path. `assertMatchesShape($expected, $actual)`: `$actual` has at least these keys and values. `assertProblem($response, 409, 'PSO_HTTP_CONFLICT')`: an RFC 9457 problem with the status, content type, `type`, `title` and code; returns the document. `pending($why)`: marks a test incomplete |
| `TestIssuer` | `new TestIssuer()` creates an ES256 key; `trust($this->app)` makes the real verifier use it; `headers($sub, $scopes, $roles)` and `token(...)` create tokens. It refuses to run when `PSO_ENV` or `APP_ENV` is `production` |
| `TestDispatch` | `TestDispatch::install($this->app)` keeps the application's real `Dispatcher` (declared events, schemas, envelope) but publishes to an in-process adapter; `assertPublished($type, $payload)`, `assertNothingPublished()`, `published()` |

A failed PSO assertion is an ordinary PHPUnit failure that also carries the differing paths, so `pso test` and Studio can show "`$.items[0].price`: expected `"49.90"`, got `"49.9"`" instead of two long dumps.

## Testing events

`TestDispatch` needs Dispatch enabled in the test environment. Add the in-memory provider to `phpunit.xml`, which is accepted outside production only:

```xml title="phpunit.xml (added lines)"
    <env name="PSO_DISPATCH_ENABLED" value="true"/>
    <env name="PSO_DISPATCH_PROVIDER" value="memory"/>
```

Events published through the outbox are rows of `pso_outbox` until the worker relays them, so assert the row; `RefreshDatabase` runs the package's outbox migration too. Events published directly are checked with `TestDispatch`:

```php title="tests/Feature/InvoiceEventsTest.php"
<?php

namespace Tests\Feature;

use App\Services\InvoiceService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use PHPUnit\Framework\Attributes\Group;
use Pso\Dispatch\Dispatcher;
use Pso\Testing\PsoAssertions;
use Pso\Testing\TestDispatch;
use Tests\TestCase;

#[Group('integration')]
class InvoiceEventsTest extends TestCase
{
    use RefreshDatabase;
    use PsoAssertions;

    public function testIssuingAnInvoiceStoresItsEventInTheOutbox(): void
    {
        $invoice = app(InvoiceService::class)->issue('order-1', '120.00');

        $this->assertDatabaseHas('pso_outbox', ['channel' => 'invoice.events']);
        $this->assertDatabaseCount('pso_outbox', 1);
        $this->assertNotNull($invoice->id);
    }

    public function testADirectPublishIsCheckedAgainstTheContract(): void
    {
        $events = TestDispatch::install($this->app);

        app(Dispatcher::class)->publish('invoice.issued',
            ['invoiceId' => 'inv-1', 'orderId' => 'order-1', 'total' => 120.0]);

        $events->assertPublished('invoice.issued', ['orderId' => 'order-1']);
    }
}
```

Broker behaviour (redelivery, dead letters, consumer groups) belongs to tests against a real broker, which the in-process adapter does not imitate.

## Running tests with pso test

```bash
pso test --service billing                      # unit tests (no group)
pso test --service billing --type integration   # #[Group('integration')]
pso test --service billing --type all --coverage
pso test --service billing --filter testCrudLifecycle
```

The category is a PHPUnit group. A test without a group is a **unit** test (`--exclude-group integration,contract,e2e`), and `#[Group('integration')]`, `contract` and `e2e` select the others. `pso test` runs `php vendor/bin/phpunit` with `--log-junit` and an events log in the service's `.pso/test-results/` (the newest 10 runs are kept), natively or in the PHP toolchain image (`--toolchain`). `--coverage` adds Clover coverage of `app/` and needs pcov or Xdebug, which the toolchain image has. `--watch` is reported as unsupported: PHPUnit has no watch mode. `php vendor/bin/phpunit` keeps working on its own.

`pso make:test` writes a test skeleton for a class of `app/`, with one pending scenario per public method. Pending tests are reported as **incomplete**, never as passed:

```bash
pso make:test ProductService --service billing --type integration
```

```text evidence="expected"
created    tests\Feature\ProductServiceIntegrationTest.php
```

Unit tests go to `tests/Unit`, the other types to `tests/Feature` with the matching `#[Group]`. `pso testing:install --service billing` adds `pso/testing` and the coverage source to a Laravel service created before PSO Testing existed; it requires PHPUnit 12 or later, and Pest is not wrapped.

## Common mistakes and troubleshooting

| Symptom | Cause and fix |
|---|---|
| every authenticated test gets `401` | `trust($this->app)` was not called in `setUp()`, or the `TestIssuer` issuer and audience differ from `phpunit.xml` |
| `PSO_DISPATCH_DISABLED` in a test | `PSO_DISPATCH_ENABLED` and `PSO_DISPATCH_PROVIDER=memory` are missing from `phpunit.xml` |
| a PostgreSQL-only feature fails on SQLite | guard the DDL with `DB::getDriverName() === 'pgsql'` as the products migration does, or run that test against PostgreSQL |
| the run ends in `ERROR` before any test, with Composer's "affected by security advisories" | Composer refuses a locked framework version that has published advisories; raise `laravel/framework` in `composer.json`, then `pso build --service billing` |
| a test is "incomplete" | it still calls `pending()`: write the scenario |
| `--watch` is ignored | PHPUnit has no watch mode |

More on the shared model of categories, reports and history: [testing overview](/testing/overview) and [testing libraries](/testing/libraries).
