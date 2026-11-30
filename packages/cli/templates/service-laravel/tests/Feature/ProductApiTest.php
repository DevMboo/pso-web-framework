<?php

namespace Tests\Feature;

use Illuminate\Foundation\Testing\RefreshDatabase;
use Pso\Testing\PsoAssertions;
use Pso\Testing\TestIssuer;
use Tests\TestCase;

/** The products API end to end through the real pipeline (security, validation, problems), on SQLite instead of PostgreSQL. */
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

    public function testCrudLifecycle(): void
    {
        $base = '{{prefix}}/products';
        $r = $this->postJson($base, ['sku' => 'KB-100', 'name' => ' Keyboard ', 'price' => '49.90'], $this->auth('products:write'));
        $r->assertCreated();
        $p = $r->json();
        $this->assertSame(['Keyboard', '49.90', true], [$p['name'], $p['price'], $p['active']]);
        $this->assertStringEndsWith('Z', $p['createdAt']);
        $this->assertArrayNotHasKey('version', $p);
        $this->assertStringEndsWith("/products/{$p['id']}", $r->headers->get('Location'));
        $dup = $this->postJson($base, ['sku' => 'KB-100', 'name' => 'Other', 'price' => '1.00'], $this->auth('products:write'));
        $this->assertProblem($dup, 409, 'PSO_HTTP_CONFLICT');
        $page = $this->getJson("{$base}?name=keyb&size=10", $this->auth('products:read'))->json();
        $this->assertSame([1, 'KB-100'], [$page['totalItems'], $page['items'][0]['sku']]);
        $put = $this->putJson("{$base}/{$p['id']}", ['sku' => 'KB-100', 'name' => 'Keyboard 2', 'price' => '59.00', 'active' => false], $this->auth('products:write'));
        $this->assertSame(['59.00', false], [$put->json('price'), $put->json('active')]);
        $this->deleteJson("{$base}/{$p['id']}", [], $this->auth('products:write'))->assertNoContent();
        $this->getJson("{$base}/{$p['id']}", $this->auth('products:read'))->assertNotFound();
    }

    public function testSecurityAndValidationSpeakTheProblemStandard(): void
    {
        $base = '{{prefix}}/products';
        $this->getJson($base)->assertUnauthorized()->assertHeader('Content-Type', 'application/problem+json');
        $this->postJson($base, [], $this->auth('products:read'))->assertForbidden();
        $r = $this->postJson($base, ['sku' => 'x', 'name' => '', 'price' => '-1'], $this->auth('products:write'));
        $r->assertStatus(400);
        $this->assertSame('PSO_VALIDATION_FAILED', $r->json('code'));
        $fields = array_values(array_unique(array_column($r->json('errors'), 'field')));
        sort($fields);
        $this->assertSame(['name', 'price', 'sku'], $fields);
        $r = $this->getJson("{$base}?sort=version", $this->auth('products:read'));
        $r->assertStatus(400);
        $this->assertStringStartsWith('sort must be one of', $r->json('detail'));
    }
}
