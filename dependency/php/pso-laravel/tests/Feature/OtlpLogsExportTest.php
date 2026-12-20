<?php

declare(strict_types=1);

namespace Pso\Tests\Feature;

use Illuminate\Contracts\Http\Kernel;
use Illuminate\Http\JsonResponse;
use Illuminate\Support\Facades\Log;
use Monolog\Logger as Monolog;
use Orchestra\Testbench\TestCase;
use Pso\Laravel\Http\PsoRequest;
use Pso\Laravel\PsoServiceProvider;
use Pso\Observability\LogExport;
use Pso\Observability\OtlpLogHandler;
use Pso\Observability\Tracing;
use Pso\Settings\ConfigurationException;
use Pso\Tests\Support\OtlpReceiver;

/**
 * OTLP logs export through the real service provider and a local collector (POST /v1/logs): opt-in with PSO_OTEL_LOGS=true, the printed
 * line's redaction applied before export, OpenTelemetry severity, the trace id of the request's span; nothing without the flag.
 */
final class OtlpLogsExportTest extends TestCase
{
    private const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
    private const VARS = ['OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_PROTOCOL', 'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_SERVICE_NAME', 'PSO_OTEL_LOGS', 'PSO_OTEL_TRACES', 'PSO_SERVICE_NAME', 'PSO_LOG_FORMAT'];

    private static ?OtlpReceiver $receiver = null;
    /** @var array<string, string> */
    private static array $env = [];

    public static function setUpBeforeClass(): void
    {
        self::$receiver = new OtlpReceiver();
    }

    public static function tearDownAfterClass(): void
    {
        self::$receiver?->stop();
        self::$receiver = null;
    }

    /** @param array<string, string> $env read by the provider (getenv), like a real deployment */
    private function boot(array $env): void
    {
        self::$env = $env;
        foreach (self::VARS as $v) {
            putenv($v);
        }
        foreach ($env as $k => $v) {
            putenv("{$k}={$v}");
        }
        LogExport::shutdown();
        parent::setUp();
    }

    protected function setUp(): void
    {
        // each test boots the application itself (boot()), after setting its environment
    }

    protected function tearDown(): void
    {
        if ($this->app !== null) {
            parent::tearDown();
        }
        LogExport::shutdown();
        foreach (self::VARS as $v) {
            putenv($v);
        }
    }

    protected function getPackageProviders($app): array
    {
        return [PsoServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $app['config']->set('cache.default', 'array');
        $app['config']->set('app.name', 'billing');
        $app['config']->set('logging.default', 'pso'); // LOG_CHANNEL=pso, what the PSO Laravel image sets
    }

    protected function defineRoutes($router): void
    {
        app()->make(Kernel::class)->prependMiddleware(PsoRequest::class);
        $router->get('pay', function () {
            Log::channel('pso')->warning('payment refused for postgres://app:s3cr3t-pw@db/billing token=tok-supersecret-1', [
                'authorization' => 'Bearer abcdefghijklmnopqrstuvwxyz', 'orderId' => 'o-42', 'amount' => 12.5, 'items' => ['apiKey' => 'api_key=k-nested-secret'],
            ]);
            Log::channel('pso')->debug('below the level: neither printed nor exported');
            return new JsonResponse(['ok' => true]);
        });
    }

    private function exportedHandler(): bool
    {
        $m = Log::channel('pso')->getLogger();
        return $m instanceof Monolog && array_filter($m->getHandlers(), fn ($h) => $h instanceof OtlpLogHandler) !== [];
    }

    public function testExportsTheRedactedLinesWithSeverityAndTraceId(): void
    {
        $this->boot(['OTEL_EXPORTER_OTLP_ENDPOINT' => self::$receiver->endpoint(), 'OTEL_EXPORTER_OTLP_PROTOCOL' => 'http/json', 'OTEL_EXPORTER_OTLP_HEADERS' => 'x-api-key=collector-key',
            'PSO_OTEL_LOGS' => 'true', 'OTEL_SERVICE_NAME' => 'billing-svc', 'PSO_LOG_FORMAT' => 'json']);
        $this->assertTrue(LogExport::enabled());
        $this->assertTrue($this->exportedHandler());
        $before = count(self::$receiver->logRecords());
        // the test client terminates the kernel like a server does: the logs are exported after the response
        $this->get('/pay', ['traceparent' => '00-' . self::TRACE . '-00f067aa0ba902b7-01'])->assertOk();
        $records = array_slice(self::$receiver->logRecords(), $before);
        $raw = implode("\n", array_column(self::$receiver->requests('/v1/logs'), 'body'));
        $this->assertSame('collector-key', self::$receiver->requests('/v1/logs')[0]['apiKey'], 'OTEL_EXPORTER_OTLP_HEADERS');
        $pay = array_values(array_filter($records, fn ($r) => str_contains(json_encode($r['body']), 'payment refused')));
        $this->assertCount(1, $pay, $raw);
        $r = $pay[0];
        $this->assertSame('payment refused for postgres://[REDACTED]@db/billing token=[REDACTED]', $r['body']['stringValue']);
        $this->assertSame(13, $r['severityNumber']);
        $this->assertSame('WARN', $r['severityText']);
        $this->assertSame(self::TRACE, strtolower($r['traceId']), 'the trace of the request span');
        $this->assertMatchesRegularExpression('/^[0-9a-f]{16}$/', strtolower($r['spanId']));
        $this->assertNotSame('00f067aa0ba902b7', strtolower($r['spanId']), "the server span's own id, not the caller's");
        $attrs = [];
        foreach ($r['attributes'] as $a) {
            $attrs[$a['key']] = array_values($a['value'])[0];
        }
        $this->assertSame('o-42', $attrs['orderId']);
        $this->assertSame('Bearer [REDACTED]', $attrs['authorization']);
        $this->assertSame(12.5, (float) $attrs['amount']);
        $this->assertSame('billing', $attrs['service']);
        $this->assertSame(self::TRACE, $attrs['traceId']);
        $this->assertArrayHasKey('correlationId', $attrs);
        $this->assertStringContainsString('[REDACTED]', $attrs['items']);
        $resource = json_encode($r['resource']);
        $this->assertStringContainsString('billing-svc', $resource, 'OTEL_SERVICE_NAME');
        foreach (['s3cr3t-pw', 'tok-supersecret-1', 'abcdefghijklmnopqrstuvwxyz', 'k-nested-secret'] as $secret) {
            $this->assertStringNotContainsString($secret, $raw, "{$secret} must not leave the process");
        }
        $this->assertStringNotContainsString('below the level', $raw, 'the channel level applies to the export too');
        $this->assertNotEmpty(array_filter($records, fn ($r) => ($r['body']['stringValue'] ?? '') === 'request' && $r['severityNumber'] === 9), 'the request line (INFO 9)');
    }

    public function testNothingIsInstalledOrSentWithoutTheFlag(): void
    {
        $this->boot(['OTEL_EXPORTER_OTLP_ENDPOINT' => self::$receiver->endpoint(), 'OTEL_EXPORTER_OTLP_PROTOCOL' => 'http/json', 'PSO_LOG_FORMAT' => 'json']);
        $this->assertFalse(LogExport::enabled());
        $this->assertFalse($this->exportedHandler());
        $before = count(self::$receiver->requests('/v1/logs'));
        $this->get('/pay')->assertOk();
        Tracing::flush();
        $this->assertCount($before, self::$receiver->requests('/v1/logs'));
    }

    public function testFalseAndNoEndpointInstallNothing(): void
    {
        $this->boot(['OTEL_EXPORTER_OTLP_ENDPOINT' => self::$receiver->endpoint(), 'PSO_OTEL_LOGS' => 'false']);
        $this->assertFalse(LogExport::enabled());
        $this->tearDown();
        $this->boot(['PSO_OTEL_LOGS' => 'true']);
        $this->assertFalse(LogExport::enabled(), 'no endpoint: nothing to export to');
        $this->assertFalse($this->exportedHandler());
    }

    public function testAnInvalidFlagIsAConfigurationError(): void
    {
        try {
            Tracing::settings(['OTEL_EXPORTER_OTLP_ENDPOINT' => 'http://127.0.0.1:4318', 'PSO_OTEL_LOGS' => 'yes'], 'billing', false);
            $this->fail('accepted PSO_OTEL_LOGS=yes');
        } catch (ConfigurationException $e) {
            $this->assertContains('PSO_OTEL_LOGS must be "true" or "false"', $e->problems);
        }
        $this->assertTrue(Tracing::settings(['PSO_OTEL_LOGS' => 'true'], 'b', false)['logs']);
        $this->assertFalse(Tracing::settings([], 'b', false)['logs']);
    }
}
