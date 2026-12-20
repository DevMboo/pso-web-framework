<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Orchestra\Testbench\TestCase;
use Pso\Laravel\CircuitBreaker;
use Pso\Laravel\ServiceClient;
use Pso\Laravel\UpstreamException;
use Pso\Settings\ConfigurationException;
use Pso\Settings\PsoSettings;
use Pso\Tests\Support\UpstreamServer;

/** Retries and circuit breaker of the ServiceClient (PSO_UPSTREAM_<NAME>_RETRY_* / _CIRCUIT_*) against a real local HTTP upstream. */
final class ServiceClientResilienceTest extends TestCase
{
    private static UpstreamServer $server;

    public static function setUpBeforeClass(): void
    {
        self::$server = new UpstreamServer();
    }

    public static function tearDownAfterClass(): void
    {
        self::$server->stop();
    }

    protected function setUp(): void
    {
        parent::setUp();
        self::$server->clear();
        CircuitBreaker::reset();
    }

    /** @param array<string, string> $orders PSO_UPSTREAM_ORDERS_<suffix> => value */
    private static function client(array $orders = [], ?int $port = null): ServiceClient
    {
        $env = ['PSO_SERVICE_NAME' => 'catalog', 'PSO_UPSTREAM_ORDERS' => '127.0.0.1:' . ($port ?? self::$server->port), 'PSO_UPSTREAM_ORDERS_TLS' => 'false',
            'PSO_UPSTREAM_ORDERS_RETRY_BACKOFF_MS' => '1'];
        foreach ($orders as $suffix => $v) {
            $env["PSO_UPSTREAM_ORDERS_{$suffix}"] = $v;
        }
        return new ServiceClient(PsoSettings::fromEnvironment($env));
    }

    /** @param array<string, mixed> $options */
    private static function failure(ServiceClient $c, string $method, string $path, array $options = []): UpstreamException
    {
        try {
            $c->send('orders', $method, $path, $options);
        } catch (UpstreamException $e) {
            return $e;
        }
        self::fail("{$method} {$path} did not fail");
    }

    public function testGetOn503IsRetriedUpToMaxAttemptsAndMappedAsBefore(): void
    {
        $e = self::failure(self::client(['RETRY_MAX_ATTEMPTS' => '3']), 'GET', '/s/503');
        self::assertSame('upstream_unavailable', $e->kind);
        self::assertSame(503, $e->upstreamStatus);
        self::assertFalse($e->circuitOpen);
        self::assertSame(3, self::$server->count());

        self::$server->clear();
        self::assertSame('upstream_timeout', self::failure(self::client(), 'GET', '/s/504')->kind);
        self::assertSame(2, self::$server->count(), 'default: 2 attempts in all');

        self::$server->clear();
        self::assertSame('bad_gateway', self::failure(self::client(['RETRY_MAX_ATTEMPTS' => '1']), 'DELETE', '/s/502')->kind);
        self::assertSame(1, self::$server->count(), 'RETRY_MAX_ATTEMPTS=1 disables the retries');
    }

    public function testOtherStatusesAreNotRetried(): void
    {
        $c = self::client(['RETRY_MAX_ATTEMPTS' => '5']);
        self::assertSame('bad_gateway', self::failure($c, 'GET', '/s/500')->kind);
        self::assertSame('upstream_rejected', self::failure($c, 'GET', '/s/429')->kind);
        self::assertSame('upstream_not_found', self::failure($c, 'GET', '/s/404')->kind);
        self::assertSame(3, self::$server->count());
    }

    public function testPostIsRetriedOnlyWithIdempotencyKeyAndTheFlag(): void
    {
        $c = self::client(['RETRY_MAX_ATTEMPTS' => '3']);
        self::failure($c, 'POST', '/s/503', ['json' => ['a' => 1]]);
        self::assertSame(1, self::$server->count(), 'POST without key: not retried');

        self::$server->clear();
        self::failure($c, 'POST', '/s/503', ['json' => ['a' => 1], 'headers' => ['Idempotency-Key' => 'k1']]);
        self::assertSame(1, self::$server->count(), 'POST with key but RETRY_NON_IDEMPOTENT unset: not retried');

        self::$server->clear();
        $flag = self::client(['RETRY_MAX_ATTEMPTS' => '3', 'RETRY_NON_IDEMPOTENT' => 'true']);
        self::failure($flag, 'POST', '/s/503', ['json' => ['a' => 1]]);
        self::assertSame(1, self::$server->count(), 'POST without key: not retried even with the flag');

        self::$server->clear();
        self::failure($flag, 'PATCH', '/s/503', ['json' => ['a' => 1], 'headers' => ['idempotency-key' => 'k2']]);
        self::assertSame(3, self::$server->count(), 'PATCH with key + flag: retried');
        self::assertSame(['k2', 'k2', 'k2'], array_column(self::$server->requests(), 'idempotencyKey'));

        self::$server->clear();
        $stream = fopen('php://memory', 'r+');
        fwrite($stream, 'body');
        rewind($stream);
        self::failure(self::client(['RETRY_MAX_ATTEMPTS' => '3']), 'PUT', '/s/503', ['body' => $stream]);
        self::assertSame(1, self::$server->count(), 'a stream body is never re-sent');
    }

    public function testRetryAfterIsHonouredExactly(): void
    {
        $t = microtime(true);
        // MAX_BACKOFF 10 ms: Retry-After is not capped by it
        self::failure(self::client(['RETRY_MAX_ATTEMPTS' => '2', 'RETRY_MAX_BACKOFF_MS' => '10']), 'GET', '/s/503', ['query' => ['ra' => '1']]);
        self::assertGreaterThanOrEqual(1.0, microtime(true) - $t);
        self::assertSame(2, self::$server->count());

        self::$server->clear();
        $t = microtime(true);
        self::failure(self::client(['RETRY_MAX_ATTEMPTS' => '2', 'RETRY_MAX_BACKOFF_MS' => '10']), 'GET', '/s/503', ['query' => ['ra' => 'soon']]);
        self::assertLessThan(0.9, microtime(true) - $t, 'an unparseable Retry-After is ignored');
        self::assertSame(2, self::$server->count());
    }

    public function testBackoffIsBounded(): void
    {
        $t = microtime(true);
        self::failure(self::client(['RETRY_MAX_ATTEMPTS' => '5', 'RETRY_BACKOFF_MS' => '50', 'RETRY_MAX_BACKOFF_MS' => '100']), 'GET', '/s/503');
        $elapsed = microtime(true) - $t;
        self::assertSame(5, self::$server->count());
        // caps 50 + 100 + 100 + 100 ms, plus slack for 5 local requests
        self::assertLessThan(0.35 + 1.5, $elapsed);
    }

    public function testTheDeadlineStopsTheRetries(): void
    {
        // the deadline is 2 attempts x 7 s: a 30 s Retry-After would end after it, so the last failure is the answer at once
        $t = microtime(true);
        $e = self::failure(self::client(['RETRY_MAX_ATTEMPTS' => '2']), 'GET', '/s/503', ['query' => ['ra' => '30']]);
        self::assertSame('upstream_unavailable', $e->kind);
        self::assertSame(1, self::$server->count());
        self::assertLessThan(2.0, microtime(true) - $t);
    }

    public function testConnectionFailuresAreRetriedAndCounted(): void
    {
        $c = self::client(['RETRY_MAX_ATTEMPTS' => '3', 'CIRCUIT_BREAKER' => 'true', 'CIRCUIT_FAILURE_THRESHOLD' => '10'], UpstreamServer::freePort());
        $e = self::failure($c, 'GET', '/s/200');
        self::assertSame('upstream_unavailable', $e->kind);
        self::assertNull($e->upstreamStatus);
        self::assertSame(['state' => 'closed', 'consecutiveFailures' => 3, 'opens' => 0, 'retries' => 2], $c->circuitState('orders'));
    }

    public function testBreakerOpensAfterThresholdFailsFastHalfOpensAndCloses(): void
    {
        $c = self::client(['RETRY_MAX_ATTEMPTS' => '1', 'CIRCUIT_BREAKER' => 'true', 'CIRCUIT_FAILURE_THRESHOLD' => '3', 'CIRCUIT_OPEN_MS' => '400']);
        self::$server->status(503);
        for ($i = 0; $i < 3; $i++) {
            self::assertFalse(self::failure($c, 'GET', '/flip')->circuitOpen);
        }
        self::assertSame(3, self::$server->count());
        self::assertSame('open', $c->circuitState('orders')['state']);

        // open: fails fast, nothing sent
        $t = microtime(true);
        $e = self::failure($c, 'GET', '/flip');
        self::assertLessThan(0.1, microtime(true) - $t);
        self::assertTrue($e->circuitOpen);
        self::assertSame('upstream_unavailable', $e->kind);
        self::assertSame(1, $e->retryAfterSeconds);
        self::assertTrue(self::failure($c, 'POST', '/flip')->circuitOpen);
        self::assertSame(3, self::$server->count(), 'the server sees exactly N requests, then none');

        // half-open after OPEN_MS: one probe reaches the server, its success closes the circuit
        usleep(450_000);
        self::$server->status(200);
        self::assertSame(200, $c->send('orders', 'GET', '/flip')->status());
        self::assertSame(4, self::$server->count());
        self::assertSame(['state' => 'closed', 'consecutiveFailures' => 0, 'opens' => 1, 'retries' => 0], $c->circuitState('orders'));

        // a 4xx is a success: it resets the count
        self::$server->status(503);
        self::failure($c, 'GET', '/flip');
        self::failure($c, 'GET', '/flip');
        self::failure($c, 'GET', '/s/404');
        self::failure($c, 'GET', '/flip');
        self::failure($c, 'GET', '/flip');
        self::assertSame('closed', $c->circuitState('orders')['state']);
        self::failure($c, 'GET', '/flip');
        self::assertSame('open', $c->circuitState('orders')['state']);
        self::assertSame(2, $c->circuitState('orders')['opens']);
    }

    public function testAFailedProbeReopensTheCircuit(): void
    {
        $c = self::client(['RETRY_MAX_ATTEMPTS' => '1', 'CIRCUIT_BREAKER' => 'true', 'CIRCUIT_FAILURE_THRESHOLD' => '2', 'CIRCUIT_OPEN_MS' => '300']);
        self::$server->status(500);
        self::failure($c, 'GET', '/flip');
        self::failure($c, 'GET', '/flip');
        self::assertTrue(self::failure($c, 'GET', '/flip')->circuitOpen);
        self::assertSame(2, self::$server->count());

        usleep(350_000);
        $probe = self::failure($c, 'GET', '/flip');
        self::assertFalse($probe->circuitOpen, 'the probe reached the server');
        self::assertSame('bad_gateway', $probe->kind);
        self::assertSame(3, self::$server->count());
        self::assertSame('open', $c->circuitState('orders')['state']);
        self::assertSame(2, $c->circuitState('orders')['opens']);

        // a fresh OPEN_MS
        self::assertTrue(self::failure($c, 'GET', '/flip')->circuitOpen);
        self::assertSame(3, self::$server->count());
    }

    public function testRetriesStopWhenTheCircuitOpens(): void
    {
        // threshold 3, 2 attempts per call: the second call opens the circuit at its first attempt and does not retry
        $c = self::client(['RETRY_MAX_ATTEMPTS' => '2', 'CIRCUIT_BREAKER' => 'true', 'CIRCUIT_FAILURE_THRESHOLD' => '3']);
        self::assertSame(503, self::failure($c, 'GET', '/s/503')->upstreamStatus);
        $second = self::failure($c, 'GET', '/s/503');
        self::assertFalse($second->circuitOpen, 'the last failure is the answer');
        self::assertSame(503, $second->upstreamStatus);
        self::assertSame(3, self::$server->count());
        self::assertTrue(self::failure($c, 'GET', '/s/503')->circuitOpen);
        self::assertSame(3, self::$server->count());
    }

    public function testTheBreakerIsOptIn(): void
    {
        $c = self::client(['RETRY_MAX_ATTEMPTS' => '1']);
        for ($i = 0; $i < 7; $i++) {
            self::assertFalse(self::failure($c, 'GET', '/s/503')->circuitOpen);
        }
        self::assertSame(7, self::$server->count());
    }

    public function testResilienceVariablesAreNotUpstreamsAndAreParsed(): void
    {
        $s = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'catalog', 'PSO_UPSTREAM_ORDERS' => 'orders:8443', 'PSO_UPSTREAM_ORDERS_RETRY_MAX_ATTEMPTS' => '4',
            'PSO_UPSTREAM_ORDERS_RETRY_BACKOFF_MS' => '250', 'PSO_UPSTREAM_ORDERS_RETRY_MAX_BACKOFF_MS' => '5000', 'PSO_UPSTREAM_ORDERS_RETRY_NON_IDEMPOTENT' => 'TRUE',
            'PSO_UPSTREAM_ORDERS_CIRCUIT_BREAKER' => 'true', 'PSO_UPSTREAM_ORDERS_CIRCUIT_FAILURE_THRESHOLD' => '7', 'PSO_UPSTREAM_ORDERS_CIRCUIT_OPEN_MS' => '1000',
            'PSO_UPSTREAM_ORDERS_CIRCUIT_HALF_OPEN_PROBES' => '2']);
        self::assertSame(['orders'], array_keys($s->upstreams));
        self::assertSame(['maxAttempts' => 4, 'backoffMs' => 250, 'maxBackoffMs' => 5000, 'nonIdempotent' => true], $s->upstreams['orders']['retry']);
        self::assertSame(['enabled' => true, 'failureThreshold' => 7, 'openMs' => 1000, 'halfOpenProbes' => 2], $s->upstreams['orders']['circuit']);

        $d = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'catalog', 'PSO_UPSTREAM_ORDERS' => 'orders:8443']);
        self::assertSame(['maxAttempts' => 2, 'backoffMs' => 100, 'maxBackoffMs' => 2000, 'nonIdempotent' => false], $d->upstreams['orders']['retry']);
        self::assertSame(['enabled' => false, 'failureThreshold' => 5, 'openMs' => 30000, 'halfOpenProbes' => 1], $d->upstreams['orders']['circuit']);
    }

    /** @return iterable<string, array{string, string}> */
    public static function invalid(): iterable
    {
        yield 'attempts 0' => ['RETRY_MAX_ATTEMPTS', '0'];
        yield 'attempts 6' => ['RETRY_MAX_ATTEMPTS', '6'];
        yield 'attempts text' => ['RETRY_MAX_ATTEMPTS', 'three'];
        yield 'backoff 0' => ['RETRY_BACKOFF_MS', '0'];
        yield 'backoff too large' => ['RETRY_BACKOFF_MS', '60001'];
        yield 'max backoff below backoff' => ['RETRY_MAX_BACKOFF_MS', '50'];
        yield 'max backoff too large' => ['RETRY_MAX_BACKOFF_MS', '70000'];
        yield 'non idempotent yes' => ['RETRY_NON_IDEMPOTENT', 'yes'];
        yield 'breaker 1' => ['CIRCUIT_BREAKER', '1'];
        yield 'threshold 0' => ['CIRCUIT_FAILURE_THRESHOLD', '0'];
        yield 'threshold 1001' => ['CIRCUIT_FAILURE_THRESHOLD', '1001'];
        yield 'open 99' => ['CIRCUIT_OPEN_MS', '99'];
        yield 'open too long' => ['CIRCUIT_OPEN_MS', '3600001'];
        yield 'probes 0' => ['CIRCUIT_HALF_OPEN_PROBES', '0'];
        yield 'probes negative' => ['CIRCUIT_HALF_OPEN_PROBES', '-1'];
    }

    #[\PHPUnit\Framework\Attributes\DataProvider('invalid')]
    public function testInvalidConfigurationIsRefusedAtStartUp(string $suffix, string $value): void
    {
        try {
            PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'catalog', 'PSO_UPSTREAM_ORDERS' => 'orders:8443', 'PSO_UPSTREAM_ORDERS_RETRY_BACKOFF_MS' => '100',
                "PSO_UPSTREAM_ORDERS_{$suffix}" => $value]);
            self::fail("PSO_UPSTREAM_ORDERS_{$suffix}={$value} was accepted");
        } catch (ConfigurationException $e) {
            self::assertCount(1, $e->problems, implode("\n", $e->problems));
            self::assertStringStartsWith("PSO_UPSTREAM_ORDERS_{$suffix} ", $e->problems[0]);
        }
    }
}
