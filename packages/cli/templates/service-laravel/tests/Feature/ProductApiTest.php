<?php

namespace Tests\Feature;

use Firebase\JWT\JWT;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Pso\Security\JwtVerifier;
use Pso\Settings\PsoSettings;
use Tests\TestCase;

/** The products API end to end through the real pipeline (security, validation, problems), on SQLite instead of PostgreSQL. */
class ProductApiTest extends TestCase
{
    use RefreshDatabase;

    private static ?\OpenSSLAsymmetricKey $key = null;

    protected function setUp(): void
    {
        parent::setUp();
        self::$key ??= openssl_pkey_new(['curve_name' => 'prime256v1', 'private_key_type' => OPENSSL_KEYTYPE_EC]);
        $d = openssl_pkey_get_details(self::$key)['ec'];
        $b64 = fn (string $s) => rtrim(strtr(base64_encode($s), '+/', '-_'), '=');
        $jwk = ['kty' => 'EC', 'crv' => 'P-256', 'x' => $b64($d['x']), 'y' => $b64($d['y']), 'kid' => 'test-1', 'use' => 'sig', 'alg' => 'ES256'];
        $this->app->singleton(JwtVerifier::class, fn ($app) => new JwtVerifier($app->make(PsoSettings::class)->jwt, fn () => ['keys' => [$jwk]]));
    }

    private function auth(string ...$scopes): array
    {
        $t = JWT::encode(['iss' => 'https://idp.test', 'aud' => 'pso-api', 'sub' => 'tester', 'exp' => time() + 300, 'scope' => implode(' ', $scopes)], self::$key, 'ES256', 'test-1');
        return ['Authorization' => "Bearer {$t}"];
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
        $dup->assertStatus(409);
        $this->assertSame('PSO_HTTP_CONFLICT', $dup->json('code'));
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
