<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Pso\Security\AuthenticationFailed;
use Pso\Security\IntrospectionCache;
use Pso\Security\RevocationFile;
use Pso\Security\RevocationList;
use Pso\Security\TokenChecks;
use Pso\Settings\ConfigurationException;
use Pso\Settings\IntrospectionSettings;
use Pso\Settings\PsoSettings;
use Pso\Tests\Support\IntrospectionServer;

/**
 * The revocation list (shared contract revocation/cases.json) and RFC 7662 introspection against a real HTTP endpoint on 127.0.0.1.
 */
final class TokenChecksTest extends TestCase
{
    private const CLIENT_ID = 'pso api:1';
    private const SECRET = 'S3cr3t-Value&=+/x';

    private static IntrospectionServer $server;
    /** @var list<string> */
    private array $files = [];

    public static function setUpBeforeClass(): void
    {
        self::$server = new IntrospectionServer();
    }

    public static function tearDownAfterClass(): void
    {
        self::$server->stop();
    }

    protected function setUp(): void
    {
        self::$server->clear();
    }

    protected function tearDown(): void
    {
        foreach ($this->files as $f) {
            @unlink($f);
        }
    }

    private function temp(string $content): string
    {
        $f = tempnam(sys_get_temp_dir(), 'pso-tc-');
        file_put_contents($f, $content);
        return $this->files[] = $f;
    }

    /** @return array<string, mixed> */
    private static function fixture(): array
    {
        $dir = getenv('PSO_FIXTURES') ?: dirname(__DIR__, 5) . '/support/fixtures/contracts';
        return json_decode((string) file_get_contents("{$dir}/revocation/cases.json"), true, 64, JSON_THROW_ON_ERROR);
    }

    private static function introspection(string $path, string $onFailure = 'closed', int $timeoutMs = 2000, int $ttl = 60, int $negative = 300, int $max = 10000): IntrospectionSettings
    {
        return new IntrospectionSettings(self::$server->url($path), self::CLIENT_ID, self::SECRET, $timeoutMs, $ttl, $negative, $max, $onFailure);
    }

    private static function reason(callable $fn): ?string
    {
        try {
            $fn();
            return null;
        } catch (AuthenticationFailed $e) {
            return $e->reason;
        }
    }

    // --- revocation list --------------------------------------------------------------------------------------------------------------

    public function testRevocationFixtureVerdictsAndInvalidFiles(): void
    {
        $f = self::fixture();
        // the list as it is written in the fixture (an object: keep the JSON shape)
        $raw = json_encode(json_decode((string) json_encode($f['list']), false), JSON_THROW_ON_ERROR);
        $list = RevocationList::parse($raw);
        $this->assertSame($list->size(), RevocationList::parseFile($this->temp($raw))->size());
        foreach ($f['cases'] as $c) {
            $this->assertSame($c['revoked'], $list->revoked($c['claims']), $c['name']);
        }
        foreach ($f['invalid'] as $c) {
            try {
                RevocationList::parse($c['content']);
                $this->fail("accepted invalid revocation file: {$c['name']}");
            } catch (\InvalidArgumentException) {
                $this->addToAssertionCount(1);
            }
        }
        // the limits and types of the contract beyond the fixture
        foreach (['{"jti":["' . str_repeat('a', 513) . '"]}', '{"jti":"revoked-1"}', '{"jti":{"a":"b"}}', '{"subjects":[{"sub":"u","issuedBefore":1.5}]}',
            '{"subjects":[{"sub":"u","issuedBefore":"2025-02-30T00:00:00Z"}]}', '{"subjects":[{"sub":"u","issuedBefore":"2025-12-20T00:00:00"}]}',
            '{"subjects":[{"sub":"","issuedBefore":1}]}', '{"subjects":[["u",1]]}', '"x"', 'null'] as $bad) {
            try {
                RevocationList::parse($bad);
                $this->fail("accepted invalid revocation file: {$bad}");
            } catch (\InvalidArgumentException) {
                $this->addToAssertionCount(1);
            }
        }
        $this->assertSame(0, RevocationList::parse('{}')->size());
        $this->assertTrue(RevocationList::parse('{"subjects":[{"sub":"u","issuedBefore":"2025-12-20T02:00:00+02:00"}]}')->revoked(['sub' => 'u', 'iat' => 1766188799]));
        $this->assertFalse(RevocationList::parse('{"subjects":[{"sub":"u","issuedBefore":"2025-12-20T02:00:00+02:00"}]}')->revoked(['sub' => 'u', 'iat' => 1766188800]));
        $this->assertTrue(RevocationList::parse('{"subjects":[{"sub":"u","issuedBefore":10}]}')->revoked(['sub' => 'u', 'iat' => '5'])); // a non-numeric iat
        $big = $this->temp('{"jti":["' . str_repeat('a', RevocationList::MAX_FILE_BYTES) . '"]}');
        $this->expectException(\InvalidArgumentException::class);
        RevocationList::parseFile($big);
    }

    public function testRevocationFileReloadKeepsTheLastGoodList(): void
    {
        $now = 1000.0;
        $clock = function () use (&$now): float {
            return $now;
        };
        $path = $this->temp('{"jti":[]}');
        touch($path, 1_700_000_000);
        $checks = new TokenChecks(new RevocationFile($path, 5, $clock), null, clock: $clock);
        $claims = ['sub' => 'user-1', 'jti' => 'token-a', 'exp' => 2000];
        $this->assertNull(self::reason(fn () => $checks->check('a.b.c', $claims)));

        file_put_contents($path, '{"jti":["token-a"]}');
        touch($path, 1_700_000_010);
        $now += 4.0; // inside the reload interval: the file is not looked at
        $this->assertNull(self::reason(fn () => $checks->check('a.b.c', $claims)));
        $now += 1.0;
        $this->assertSame('revoked', self::reason(fn () => $checks->check('a.b.c', $claims)));

        file_put_contents($path, '{"jti":"not a list"}'); // an invalid replacement: ignored, the list is not cleared
        touch($path, 1_700_000_020);
        $now += 5.0;
        $this->assertSame('revoked', self::reason(fn () => $checks->check('a.b.c', $claims)));
        unlink($path); // an unreadable replacement: same
        $now += 5.0;
        $this->assertSame('revoked', self::reason(fn () => $checks->check('a.b.c', $claims)));

        file_put_contents($path, '{"subjects":[{"sub":"user-2","issuedBefore":"2030-01-01T00:00:00Z"}]}'); // a valid replacement applies
        $now += 5.0;
        $this->assertNull(self::reason(fn () => $checks->check('a.b.c', $claims)));
        $this->assertSame('revoked', self::reason(fn () => $checks->check('a.b.c', ['sub' => 'user-2', 'iat' => 1_800_000_000, 'exp' => 2000])));

        $this->expectException(\InvalidArgumentException::class); // a file must be valid when the service starts
        new RevocationFile($this->temp('[]'));
    }

    // --- introspection -----------------------------------------------------------------------------------------------------------------

    public function testActiveTokenIsAcceptedAndTheRequestIsRfc7662(): void
    {
        $checks = new TokenChecks(null, self::introspection('active'));
        $token = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig+/=';
        $this->assertNull(self::reason(fn () => $checks->check($token, ['sub' => 'user-1', 'exp' => time() + 600])));
        $requests = self::$server->requests();
        $this->assertCount(1, $requests);
        $r = $requests[0];
        $this->assertSame('POST', $r['method']);
        $this->assertSame('application/x-www-form-urlencoded', $r['contentType']);
        $this->assertSame('application/json', $r['accept']);
        $this->assertSame('Basic ' . base64_encode(urlencode(self::CLIENT_ID) . ':' . urlencode(self::SECRET)), $r['authorization']);
        $this->assertSame('Basic cHNvK2FwaSUzQTE6UzNjcjN0LVZhbHVlJTI2JTNEJTJCJTJGeA==', $r['authorization']); // RFC 6749 2.3.1, spelled out
        parse_str($r['body'], $form);
        $this->assertSame(['token' => $token, 'token_type_hint' => 'access_token'], $form);

        // a matching sub is fine; a different sub is a mismatch, treated as inactive
        $this->assertNull(self::reason(fn () => (new TokenChecks(null, self::introspection('active-same-sub')))->check('t1', ['sub' => 'user-1', 'exp' => time() + 600])));
        $this->assertSame('inactive', self::reason(fn () => (new TokenChecks(null, self::introspection('active-other-sub', 'open')))->check('t1', ['sub' => 'user-1', 'exp' => time() + 600])));
    }

    public function testInactiveIsRefusedWhateverTheFailurePolicy(): void
    {
        foreach (['closed', 'open'] as $policy) {
            $checks = new TokenChecks(null, self::introspection('inactive', $policy));
            $this->assertSame('inactive', self::reason(fn () => $checks->check('t-' . $policy, ['sub' => 'user-1', 'exp' => time() + 600])), $policy);
        }
    }

    public function testTimeoutIsAFailureClosedRefusesOpenAccepts(): void
    {
        $claims = ['sub' => 'user-1', 'exp' => time() + 600];
        $started = microtime(true);
        $this->assertSame('introspection_unavailable', self::reason(fn () => (new TokenChecks(null, self::introspection('slow', 'closed', 300)))->check('t', $claims)));
        $this->assertLessThan(1.2, microtime(true) - $started, 'the timeout covers the whole exchange');
        $this->assertNull(self::reason(fn () => (new TokenChecks(null, self::introspection('slow', 'open', 300)))->check('t', $claims)));
    }

    public function testServerErrorsAndBadAnswersAreFailuresAndNeverCached(): void
    {
        $claims = ['sub' => 'user-1', 'exp' => time() + 600];
        foreach (['error', 'unauthorized', 'redirect', 'not-json', 'active-string', 'no-active', 'big'] as $path) {
            self::$server->clear();
            $closed = new TokenChecks(null, self::introspection($path));
            $this->assertSame('introspection_unavailable', self::reason(fn () => $closed->check('t', $claims)), $path);
            $this->assertSame('introspection_unavailable', self::reason(fn () => $closed->check('t', $claims)), $path);
            $this->assertCount(2, self::$server->requests(), "a failure is not cached ({$path})");
            $this->assertSame(0, $closed->cache()?->count());
            $this->assertNull(self::reason(fn () => (new TokenChecks(null, self::introspection($path, 'open')))->check('t', $claims)), $path);
        }
        // an unreachable endpoint (nothing listens on the port)
        $probe = stream_socket_server('tcp://127.0.0.1:0');
        $port = (int) substr((string) strrchr((string) stream_socket_get_name($probe, false), ':'), 1);
        fclose($probe);
        $down = new TokenChecks(null, new IntrospectionSettings("http://127.0.0.1:{$port}/x", 'c', 's', 500));
        $this->assertSame('introspection_unavailable', self::reason(fn () => $down->check('t', $claims)));
    }

    public function testRedirectIsNotFollowed(): void
    {
        $this->assertSame('introspection_unavailable', self::reason(fn () => (new TokenChecks(null, self::introspection('redirect')))->check('t', ['sub' => 'u', 'exp' => time() + 60])));
        $this->assertSame(['/redirect'], array_column(self::$server->requests(), 'path'));
    }

    public function testCacheIsBoundedByTheTokenExpiry(): void
    {
        $now = (float) time();
        $clock = function () use (&$now): float {
            return $now;
        };
        $checks = new TokenChecks(null, self::introspection('active', ttl: 3600), clock: $clock);
        $claims = ['sub' => 'user-1', 'exp' => $now + 2];
        $checks->check('token-1', $claims);
        $checks->check('token-1', $claims);
        $this->assertCount(1, self::$server->requests(), 'the second verification is served from the cache');
        $entry = $checks->cache()?->entry(IntrospectionCache::key('token-1'));
        $this->assertSame([true, $now + 2], $entry, 'cached until the token expires, not for CACHE_TTL');
        $this->assertNull($checks->cache()?->entry('token-1'), 'the key is the SHA-256 of the token, never the token');
        $now += 2.5;
        $checks->check('token-1', $claims); // the entry expired with the token: the endpoint is asked again
        $this->assertCount(2, self::$server->requests());

        // CACHE_TTL bounds a long-lived token; a response "exp" bounds it further
        $checks = new TokenChecks(null, self::introspection('active', ttl: 30), clock: $clock);
        $checks->check('token-2', ['sub' => 'user-1', 'exp' => $now + 600]);
        $this->assertSame([true, $now + 30], $checks->cache()?->entry(IntrospectionCache::key('token-2')));
        $responseExp = (int) $now + 10;
        $checks = new TokenChecks(null, self::introspection("active-exp?exp={$responseExp}", ttl: 30), clock: $clock);
        $checks->check('token-3', ['sub' => 'user-1', 'exp' => $now + 600]);
        $this->assertSame([true, (float) $responseExp], $checks->cache()?->entry(IntrospectionCache::key('token-3')));

        // inactive: NEGATIVE_CACHE_TTL, bounded by exp; TTL 0 = no cache
        self::$server->clear();
        $checks = new TokenChecks(null, self::introspection('inactive', negative: 300), clock: $clock);
        $this->assertSame('inactive', self::reason(fn () => $checks->check('token-4', ['sub' => 'user-1', 'exp' => $now + 100])));
        $this->assertSame('inactive', self::reason(fn () => $checks->check('token-4', ['sub' => 'user-1', 'exp' => $now + 100])));
        $this->assertCount(1, self::$server->requests());
        $this->assertSame([false, $now + 100], $checks->cache()?->entry(IntrospectionCache::key('token-4')));
        $checks = new TokenChecks(null, self::introspection('active', ttl: 0), clock: $clock);
        $checks->check('token-5', ['sub' => 'user-1', 'exp' => $now + 100]);
        $this->assertSame(0, $checks->cache()?->count());
    }

    public function testCacheIsBoundedInEntries(): void
    {
        $now = 100.0;
        $cache = new IntrospectionCache(2, function () use (&$now): float {
            return $now;
        });
        $cache->put('a', true, 200);
        $cache->put('b', true, 110);
        $now = 120.0; // b expired
        $cache->put('c', true, 300);
        $this->assertSame([true, true, null], [$cache->get('a'), $cache->get('c'), $cache->get('b')], 'expired entries are removed first');
        $cache->put('d', false, 300);
        $this->assertSame(2, $cache->count());
        $this->assertNull($cache->get('a'), 'then the oldest is evicted');
        $this->assertSame([true, false], [$cache->get('c'), $cache->get('d')]);
        $now = 300.0;
        $this->assertNull($cache->get('c'), 'never served at or after its expiry');
    }

    // --- configuration -----------------------------------------------------------------------------------------------------------------

    /** @param array<string, string> $extra */
    private static function env(array $extra): array
    {
        return array_filter($extra + ['PSO_SERVICE_NAME' => 'catalog', 'PSO_JWT_ISSUER' => 'https://idp.test', 'PSO_JWT_AUDIENCE' => 'pso-api',
            'PSO_JWT_JWKS_URI' => 'https://idp.test/jwks'], fn ($v) => $v !== null);
    }

    /** @param array<string, string|null> $extra */
    private function problems(array $extra): string
    {
        try {
            PsoSettings::fromEnvironment(self::env($extra));
        } catch (ConfigurationException $e) {
            $this->assertStringNotContainsString(self::SECRET, $e->getMessage(), 'a secret value is never echoed');
            return $e->getMessage();
        }
        $this->fail('accepted: ' . json_encode(array_diff_key($extra, ['PSO_JWT_INTROSPECTION_CLIENT_SECRET' => 1])));
    }

    public function testConfigurationValidation(): void
    {
        $ok = ['PSO_JWT_INTROSPECTION_URI' => 'https://idp.test/introspect', 'PSO_JWT_INTROSPECTION_CLIENT_ID' => 'api', 'PSO_JWT_INTROSPECTION_CLIENT_SECRET' => self::SECRET];
        $s = PsoSettings::fromEnvironment(self::env($ok))->jwt->introspection;
        $this->assertNotNull($s);
        $this->assertSame([2000, 60, 300, 10000, 'closed'], [$s->timeoutMs, $s->cacheTtlSeconds, $s->negativeCacheTtlSeconds, $s->cacheMaxEntries, $s->onFailure]);
        $this->assertStringNotContainsString(self::SECRET, print_r($s, true));
        $this->assertStringNotContainsString(self::SECRET, var_export((array) json_decode((string) json_encode($s), true), true));
        $this->assertNull(PsoSettings::fromEnvironment(self::env([]))->jwt->introspection, 'opt-in: nothing changes without the variables');
        $this->assertNull(PsoSettings::fromEnvironment(self::env([]))->jwt->revocationFile);

        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_URI: must use https', $this->problems(['PSO_JWT_INTROSPECTION_URI' => 'http://idp.test/introspect'] + $ok));
        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_URI: must use https', $this->problems(['PSO_JWT_INTROSPECTION_URI' => 'http://127.0.0.1:9000/i', 'PSO_ENV' => 'production'] + $ok));
        PsoSettings::fromEnvironment(self::env(['PSO_JWT_INTROSPECTION_URI' => 'http://127.0.0.1:9000/i'] + $ok)); // loopback http in development
        PsoSettings::fromEnvironment(self::env(['PSO_JWT_INTROSPECTION_URI' => 'http://[::1]:9000/i'] + $ok));
        $this->assertStringContainsString('credentials in the URL', $this->problems(['PSO_JWT_INTROSPECTION_URI' => 'https://a:b@idp.test/i'] + $ok));
        $this->assertStringContainsString('must be an absolute URL', $this->problems(['PSO_JWT_INTROSPECTION_URI' => '/introspect'] + $ok));
        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_PRIVATE_HOSTS', $this->problems(['PSO_JWT_INTROSPECTION_URI' => 'https://169.254.169.254/i'] + $ok));
        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_PRIVATE_HOSTS', $this->problems(['PSO_JWT_INTROSPECTION_URI' => 'https://10.0.0.5:8443/i'] + $ok));
        PsoSettings::fromEnvironment(self::env(['PSO_JWT_INTROSPECTION_URI' => 'https://10.0.0.5:8443/i', 'PSO_JWT_INTROSPECTION_PRIVATE_HOSTS' => '10.0.0.5:8443'] + $ok));

        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_CLIENT_ID is required', $this->problems(['PSO_JWT_INTROSPECTION_CLIENT_ID' => null] + $ok));
        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_CLIENT_SECRET or PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE is required', $this->problems(['PSO_JWT_INTROSPECTION_CLIENT_SECRET' => null] + $ok));
        $secretFile = $this->temp("  file-secret\n");
        $this->assertStringContainsString('set only one of', $this->problems(['PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE' => $secretFile] + $ok));
        $fromFile = PsoSettings::fromEnvironment(self::env(['PSO_JWT_INTROSPECTION_CLIENT_SECRET' => null, 'PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE' => $secretFile] + $ok));
        $this->assertSame('file-secret', $fromFile->jwt->introspection?->clientSecret());
        $this->assertStringContainsString('the file is empty', $this->problems(['PSO_JWT_INTROSPECTION_CLIENT_SECRET' => null, 'PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE' => $this->temp(" \n")] + $ok));
        $this->assertStringContainsString('cannot be read', $this->problems(['PSO_JWT_INTROSPECTION_CLIENT_SECRET' => null, 'PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE' => '/nowhere/secret'] + $ok));
        $this->assertStringContainsString('larger than 4 KiB', $this->problems(['PSO_JWT_INTROSPECTION_CLIENT_SECRET' => null, 'PSO_JWT_INTROSPECTION_CLIENT_SECRET_FILE' => $this->temp(str_repeat('s', 4097))] + $ok));

        foreach (['PSO_JWT_INTROSPECTION_TIMEOUT_MS' => ['99', '10001', '2s', '-1'], 'PSO_JWT_INTROSPECTION_CACHE_TTL_SECONDS' => ['3601', '1.5'],
            'PSO_JWT_INTROSPECTION_NEGATIVE_CACHE_TTL_SECONDS' => ['3601'], 'PSO_JWT_INTROSPECTION_CACHE_MAX_ENTRIES' => ['0', '100001']] as $var => $values) {
            foreach ($values as $v) {
                $this->assertStringContainsString("{$var} must be an integer", $this->problems([$var => $v] + $ok));
            }
        }
        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_ON_FAILURE must be closed or open', $this->problems(['PSO_JWT_INTROSPECTION_ON_FAILURE' => 'ignore'] + $ok));
        $this->assertSame('open', PsoSettings::fromEnvironment(self::env(['PSO_JWT_INTROSPECTION_ON_FAILURE' => 'open'] + $ok))->jwt->introspection?->onFailure);

        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_CLIENT_SECRET has no effect without PSO_JWT_INTROSPECTION_URI', $this->problems(['PSO_JWT_INTROSPECTION_URI' => null] + $ok));
        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_TIMEOUT_MS has no effect', $this->problems(['PSO_JWT_INTROSPECTION_TIMEOUT_MS' => '500']));
        $this->assertStringContainsString('PSO_JWT_INTROSPECTION_URI requires JWT validation', $this->problems(['PSO_JWT_ISSUER' => null, 'PSO_JWT_AUDIENCE' => null, 'PSO_JWT_JWKS_URI' => null] + $ok));

        // revocation
        $list = $this->temp('{"jti":["x"]}');
        $jwt = PsoSettings::fromEnvironment(self::env(['PSO_JWT_REVOCATION_FILE' => $list, 'PSO_JWT_REVOCATION_RELOAD_SECONDS' => '30']))->jwt;
        $this->assertSame([$list, 30], [$jwt->revocationFile, $jwt->revocationReloadSeconds]);
        $this->assertStringContainsString('PSO_JWT_REVOCATION_FILE: the revocation file does not exist', $this->problems(['PSO_JWT_REVOCATION_FILE' => '/nowhere/revoked.json']));
        $this->assertStringContainsString('PSO_JWT_REVOCATION_FILE: the revocation file is not JSON', $this->problems(['PSO_JWT_REVOCATION_FILE' => $this->temp('jti: x')]));
        $this->assertStringContainsString('PSO_JWT_REVOCATION_RELOAD_SECONDS must be an integer between 1 and 300', $this->problems(['PSO_JWT_REVOCATION_FILE' => $list, 'PSO_JWT_REVOCATION_RELOAD_SECONDS' => '0']));
        $this->assertStringContainsString('PSO_JWT_REVOCATION_RELOAD_SECONDS has no effect', $this->problems(['PSO_JWT_REVOCATION_RELOAD_SECONDS' => '10']));
        $this->assertStringContainsString('PSO_JWT_REVOCATION_FILE requires JWT validation', $this->problems(['PSO_JWT_ISSUER' => null, 'PSO_JWT_AUDIENCE' => null, 'PSO_JWT_JWKS_URI' => null, 'PSO_JWT_REVOCATION_FILE' => $list]));
    }
}
