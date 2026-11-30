<?php

declare(strict_types=1);

namespace Pso\Testing\Tests;

use Firebase\JWT\JWK;
use Firebase\JWT\JWT;
use PHPUnit\Framework\TestCase;
use Pso\Testing\Diff;
use Pso\Testing\PsoAssertionFailedError;
use Pso\Testing\PsoAssertions;
use Pso\Testing\TestIssuer;

/** PSO Testing for PHP, tested with real failures: what a failing assertion carries, and what the issuer signs. */
final class PsoTestingTest extends TestCase
{
    use PsoAssertions;

    /** @return array<string, mixed> */
    private static function payload(\Throwable $e): array
    {
        self::assertMatchesRegularExpression('/PSO-DIFF:\s*([A-Za-z0-9_-]+)/', $e->getMessage());
        preg_match('/PSO-DIFF:\s*([A-Za-z0-9_-]+)/', $e->getMessage(), $m);
        return json_decode(base64_decode(strtr($m[1], '-_', '+/')), true);
    }

    public function testStructureFailuresListEveryDifferingPathWithTypes(): void
    {
        try {
            $this->assertStructure(['status' => 'ACTIVE', 'stock' => 100, 'tags' => ['a', 'b']], ['status' => 'INACTIVE', 'stock' => 80, 'tags' => ['a']]);
            self::fail('no failure');
        } catch (PsoAssertionFailedError $e) {
            $byPath = [];
            foreach (self::payload($e)['differences'] as $d) {
                $byPath[$d['path']] = [$d['expected'] ?? null, $d['actual'] ?? null];
            }
            self::assertSame(['$.status' => ['"ACTIVE"', '"INACTIVE"'], '$.stock' => ['100', '80'], '$.tags[1]' => ['"b"', null]], $byPath);
        }
    }

    public function testSecretsAreNeverShownAndTypeChangesAreReported(): void
    {
        $d = Diff::values(['price' => '10.00', 'password' => 's3cret-A'], ['price' => 10, 'password' => 's3cret-B']);
        self::assertSame(['type', 'changed'], array_column($d, 'kind'));
        self::assertStringNotContainsString('s3cret', json_encode($d));
        self::assertSame('Authorization: Bearer [redacted]', Diff::redact('Authorization: Bearer abcdefghijklmnop'));
    }

    public function testMatchesShapeComparesOnlyTheExpectedKeys(): void
    {
        $this->assertMatchesShape(['name' => 'Desk'], ['id' => 1, 'name' => 'Desk', 'extra' => true]);
        $this->expectException(PsoAssertionFailedError::class);
        $this->assertMatchesShape(['name' => 'Desk'], ['id' => 1, 'name' => 'Chair']);
    }

    public function testTheIssuerSignsEs256TokensWithItsOwnKey(): void
    {
        $issuer = new TestIssuer('https://idp.test', 'pso-api');
        $claims = JWT::decode($issuer->token('ana', ['products:read'], ['admin']), JWK::parseKeySet($issuer->jwks(), 'ES256'));
        self::assertSame(['ana', 'products:read', ['admin'], 'pso-api'], [$claims->sub, $claims->scope, $claims->roles, $claims->aud]);
        self::assertStringStartsWith('Bearer ', $issuer->headers('ana')['Authorization']);
    }

    public function testTheIssuerRefusesAProductionProcess(): void
    {
        putenv('PSO_ENV=production');
        try {
            $this->expectExceptionMessage('refuses to run in a production process');
            new TestIssuer();
        } finally {
            putenv('PSO_ENV');
        }
    }
}
