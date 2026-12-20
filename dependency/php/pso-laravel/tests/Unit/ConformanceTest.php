<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\TestCase;
use Pso\Dispatch\DispatchException;
use Pso\Dispatch\Envelope;
use Pso\Dispatch\EventDecl;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\Schema;
use Pso\Dispatch\Trust;
use Pso\Http\Correlation;
use Pso\Json\Canonical;
use Pso\Observability\Redaction;
use Pso\Problems\ProblemCatalog;
use Pso\RateLimit\TokenBuckets;
use Pso\Security\JwtVerifier;
use Pso\Security\Principal;
use Pso\Settings\JwtSettings;

/** The language-neutral contracts of support/fixtures/contracts: PHP must reach the verdict TypeScript, Java, C# and Python reach. */
final class ConformanceTest extends TestCase
{
    public static function fixture(string $rel): mixed
    {
        $dir = getenv('PSO_FIXTURES') ?: dirname(__DIR__, 5) . '/support/fixtures/contracts';
        return Canonical::parse((string) file_get_contents("{$dir}/{$rel}"));
    }

    public function testEnvelopes(): void
    {
        $f = self::fixture('dispatch/envelopes.json');
        foreach ($f->valid as $c) {
            $this->assertSame([], Envelope::problems($c->envelope), $c->name);
            $this->assertSame($c->canonical, Envelope::parse(Canonical::serialize($c->envelope))->serialize(), $c->name);
            $this->assertSame($c->canonical, Envelope::parse($c->canonical)->serialize(), $c->name);
        }
        foreach ($f->invalid as $c) {
            $this->assertNotSame([], Envelope::problems($c->envelope), $c->name);
            try {
                Envelope::parse(Canonical::serialize($c->envelope));
                $this->fail("accepted: {$c->name}");
            } catch (DispatchException $e) {
                $this->assertSame('PSO_DISPATCH_ENVELOPE_INVALID', $e->codeName);
            }
        }
        $bad = Canonical::parse(Canonical::serialize($f->valid[0]->envelope));
        $bad->source = "users-service\n";
        $this->assertContains('source is invalid', Envelope::problems($bad));
    }

    public function testSignatures(): void
    {
        foreach (self::fixture('dispatch/signatures.json')->cases as $c) {
            $this->assertSame($c->signature, Trust::sign($c->key, $c->channel, $c->body), $c->name);
            $t = new Trust('required', null, ['fixture-service' => [$c->key]]);
            $this->assertSame('verified', $t->verify($c->channel, $c->body, $c->signature, 'fixture-service'));
            $this->assertSame('invalid', $t->verify($c->channel . 'x', $c->body, $c->signature, 'fixture-service'));
            $this->assertSame('unsigned', $t->verify($c->channel, $c->body, null, 'fixture-service'));
            $this->assertSame('unknown-source', $t->verify($c->channel, $c->body, $c->signature, 'other'));
        }
    }

    public function testEventOwnership(): void
    {
        $fx = self::fixture('dispatch/producers.json');
        $this->assertGreaterThanOrEqual(9, count($fx->cases));
        foreach ($fx->cases as $c) {
            $decl = new EventDecl('orders.placed', 1, 'orders.events', publish: ($c->decl->publish ?? true) !== false, from: $c->decl->from ?? null);
            $this->assertSame($c->allowed, Trust::producerAllowed($c->self, $decl, $c->source), $c->name);
        }
        foreach ($fx->invalidDeclarations as $c) {
            $this->assertNotEmpty(array_filter(EventRegistry::problems([$c->event]), fn ($p) => str_contains($p, 'from ')), $c->name);
        }
        $this->assertSame([], EventRegistry::problems([(object) ['name' => 'orders.placed', 'version' => 1, 'channel' => 'orders.events', 'publish' => false, 'from' => 'orders']]));
    }

    public function testSchemaCases(): void
    {
        $f = self::fixture('dispatch/schema-cases.json');
        $this->assertSame([], Schema::schemaProblems($f->schema));
        foreach ($f->cases as $c) {
            $this->assertSame($c->valid, Schema::validate($f->schema, $c->value) === [], Canonical::serialize($c->value));
        }
    }

    public function testProblemCatalogMatchesTheContract(): void
    {
        $f = self::fixture('problem/catalog.json');
        $expected = array_map(fn ($k) => [$k->legacy, $k->status, $k->code, $k->slug, $k->title, $k->detail], $f->kinds);
        $this->assertSame($expected, array_map(fn ($k) => [$k['legacy'], $k['status'], $k['code'], $k['slug'], $k['title'], $k['detail']], ProblemCatalog::KINDS));
        $b = ProblemCatalog::body('not_found', 'abcd1234', '/billing/x?q=1');
        $this->assertSame(['type', 'title', 'status', 'detail', 'instance', 'code', 'correlationId', 'error'], array_keys($b));
        $this->assertSame('/billing/x', $b['instance']);
    }

    public function testCorrelationAndAuthorization(): void
    {
        $f = self::fixture('conformance/http.json');
        foreach ($f->correlation->cases as $c) {
            $this->assertSame($c->propagated, Correlation::accept($c->incoming) === $c->incoming, $c->name);
        }
        foreach ($f->authorization->cases as $c) {
            $p = new Principal('u', 'i', ['a'], $c->principal->scopes, $c->principal->roles, time() + 60, []);
            $this->assertSame($c->allowed, $p->allows($c->requirement->scopes, $c->requirement->roles), $c->name);
        }
    }

    public function testRateLimitContract(): void
    {
        $f = self::fixture('ratelimit/contract.json');
        foreach ($f->bucket as $c) {
            $now = 0.0;
            $b = new TokenBuckets(new \Pso\RateLimit\MemoryBucketStore(), function () use (&$now): float {
                return $now; // by reference: an arrow function would capture the value once
            });
            foreach ($c->steps as $st) {
                $now = (float) $st->t;
                $d = $b->check($st->key, $c->policy->limit, $c->policy->windowSeconds, $c->policy->burst);
                $this->assertSame($st->allowed, $d['allowed'], $c->name);
                if (isset($st->remaining)) {
                    $this->assertSame($st->remaining, $d['remaining']);
                }
                if (isset($st->retryAfter)) {
                    $this->assertSame($st->retryAfter, $d['retryAfter']);
                }
            }
        }
        foreach ($f->clientAddress->cases as $c) {
            $proxies = (isset($c->trusted) && $c->trusted === false) ? [] : $f->clientAddress->trustedProxies;
            $this->assertSame($c->expect, TokenBuckets::clientAddress($c->peer, $c->xff, $proxies), $c->name);
        }
    }

    public function testJwtCases(): void
    {
        $f = self::fixture('jwt/cases.json');
        $cfg = new JwtSettings($f->issuer, $f->audience, 'https://idp.test/jwks', $f->algorithms, null, [], 'roles', 30);
        $v = new JwtVerifier($cfg, fn () => json_decode(Canonical::serialize($f->jwks), true));
        foreach ($f->cases as $c) {
            try {
                $v->verify($c->token);
                $this->assertTrue($c->authenticated, "accepted: {$c->name}");
            } catch (\Pso\Security\AuthenticationFailed) {
                $this->assertFalse($c->authenticated, "refused: {$c->name}");
            }
        }
    }

    public function testCanonicalNumbersAndRedaction(): void
    {
        $cases = [[0, '0'], [1.5, '1.5'], [0.1, '0.1'], [1e-7, '1e-7'], [0.000001, '0.000001'], [1e21, '1e+21'], [1e20, '100000000000000000000'], [123456789012345680000.0, '123456789012345680000'],
            [1.7976931348623157e308, '1.7976931348623157e+308'], [5e-324, '5e-324'], [-12.34, '-12.34'], [1.5e16, '15000000000000000'], [1.23e-18, '1.23e-18'], [100, '100']];
        foreach ($cases as [$v, $s]) {
            $this->assertSame($s, Canonical::formatNumber($v));
        }
        $jwt = self::fixture('jwt/cases.json')->cases[0]->token;
        $o = Redaction::apply("token {$jwt} Authorization: Bearer abcdefghijk postgres://u:pw@db/x password=hunter2 api_key=k1");
        foreach ([$jwt, 'abcdefghijk', 'pw@', 'hunter2', '=k1'] as $secret) {
            $this->assertStringNotContainsString($secret, $o);
        }
    }
}
