<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Pso\Http\Cors;

final class CorsTest extends TestCase
{
    public function testOnlyListedOriginsMethodsAndHeadersAreAllowed(): void
    {
        $cors = new Cors(['https://app.example'], 'X-Correlation-ID');
        $this->assertTrue($cors->enabled());
        $ok = $cors->preflight('https://app.example', 'patch', 'authorization, content-type, x-correlation-id');
        $this->assertSame('https://app.example', $ok['Access-Control-Allow-Origin']);
        $this->assertSame('GET, POST, PUT, PATCH, DELETE', $ok['Access-Control-Allow-Methods']);
        $this->assertSame('Authorization, Content-Type, X-Correlation-ID', $ok['Access-Control-Allow-Headers']);
        $this->assertArrayNotHasKey('Access-Control-Allow-Credentials', $ok, 'cookies are never allowed');
        $this->assertSame([], $cors->preflight('https://evil.example', 'GET', null), 'an unlisted origin');
        $this->assertSame([], $cors->preflight('https://app.example.evil.example', 'GET', null), 'exact match, not a prefix');
        $this->assertSame([], $cors->preflight('https://app.example', 'TRACE', null), 'a method outside the list');
        $this->assertSame([], $cors->preflight('https://app.example', 'GET', 'X-Admin'), 'a header outside the list');
        $this->assertSame(['Access-Control-Allow-Origin' => 'https://app.example', 'Vary' => 'Origin'], $cors->actual('https://app.example'));
        $this->assertSame([], $cors->actual('https://evil.example'));
        $this->assertSame([], $cors->actual(null));
    }

    public function testNoListAllowsNothing(): void
    {
        $cors = new Cors([]);
        $this->assertFalse($cors->enabled());
        $this->assertSame([], $cors->preflight('https://app.example', 'GET', null));
        $this->assertSame([], $cors->actual('https://app.example'));
    }

    public function testAPreflightIsAnOptionsRequestWithAnOriginAndARequestedMethod(): void
    {
        $this->assertTrue(Cors::isPreflight('OPTIONS', 'https://a', 'GET'));
        $this->assertFalse(Cors::isPreflight('OPTIONS', null, 'GET'));
        $this->assertFalse(Cors::isPreflight('OPTIONS', 'https://a', null));
        $this->assertFalse(Cors::isPreflight('GET', 'https://a', 'GET'));
    }
}
