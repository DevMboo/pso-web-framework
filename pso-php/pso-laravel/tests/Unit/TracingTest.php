<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use OpenTelemetry\API\Trace\SpanKind;
use OpenTelemetry\SDK\Trace\SpanExporter\InMemoryExporter;
use OpenTelemetry\SDK\Trace\SpanProcessor\SimpleSpanProcessor;
use OpenTelemetry\SDK\Trace\TracerProvider;
use PHPUnit\Framework\TestCase;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\Envelope;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\MemoryAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Http\Correlation;
use Pso\Observability\Tracing;
use Pso\Settings\ConfigurationException;
use Pso\Settings\PsoSettings;

/** Tracing of the PHP runtime: the rules shared by every PSO runtime, W3C continuation, and Dispatch producer -> consumer through the envelope. */
final class TracingTest extends TestCase
{
    private const CALLER = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    private InMemoryExporter $exporter;

    protected function setUp(): void
    {
        $this->exporter = new InMemoryExporter();
        Tracing::useProvider(new TracerProvider([new SimpleSpanProcessor($this->exporter)]));
    }

    public function testARequestContinuesTheCallersTrace(): void
    {
        $span = Tracing::server('GET', '/orders/1', ['traceparent' => self::CALLER]);
        $this->assertSame('4bf92f3577b34da6a3ce929d0e0e4736', $span->traceId());
        $span->end(200, '/orders/{id}');
        $s = $this->exporter->getSpans()[0];
        $this->assertSame(SpanKind::KIND_SERVER, $s->getKind());
        $this->assertSame('GET /orders/{id}', $s->getName());
        $this->assertSame('00f067aa0ba902b7', $s->getParentSpanId());
        $this->assertNull($s->getAttributes()->get('url.query'));
    }

    public function testADispatchConsumerSpanIsAChildOfTheProducerSpan(): void
    {
        $dir = sys_get_temp_dir() . '/pso-tracing-' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents("{$dir}/orders.events.json", json_encode(['events' => [['name' => 'orders.placed', 'version' => 1, 'channel' => 'orders-t']]]));
        $s = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'orders', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'redis', 'PSO_DISPATCH_REDIS_URL' => 'redis://unused:6379']);
        $a = new MemoryAdapter();
        $d = new Dispatcher($s->service, $s->dispatch, $a, EventRegistry::fromDirectory($dir), new MemoryIdempotencyStore(), null, fn (int $ms) => null);
        $seen = [];
        $d->register('orders.placed', function () use (&$seen): void {
            $seen[] = Correlation::traceId();
        });
        $a->declare('orders-t', 'orders');
        $request = Tracing::server('POST', '/orders', ['traceparent' => self::CALLER]);
        Correlation::begin('corr-trace-1', $request->traceparent());
        $d->publish('orders.placed', ['orderId' => 'o-1']);
        Correlation::end();
        $request->end(201);
        $d->work(fn () => null);
        $byKind = [];
        foreach ($this->exporter->getSpans() as $span) {
            $byKind[$span->getKind()] = $span;
        }
        $producer = $byKind[SpanKind::KIND_PRODUCER];
        $consumer = $byKind[SpanKind::KIND_CONSUMER];
        $env = Envelope::parse($a->published[0]['body']);
        $this->assertSame(explode('-', $env->traceparent)[2], $producer->getSpanId(), 'the envelope carries the producer span');
        $this->assertSame($producer->getSpanId(), $consumer->getParentSpanId());
        $this->assertSame('4bf92f3577b34da6a3ce929d0e0e4736', $consumer->getTraceId());
        $this->assertSame(['4bf92f3577b34da6a3ce929d0e0e4736'], $seen, 'the handler runs inside the consumer span');
        $this->assertSame('orders-t process', $consumer->getName());
    }

    public function testConfigurationRules(): void
    {
        $s = Tracing::settings(['OTEL_EXPORTER_OTLP_ENDPOINT' => 'http://collector:4318', 'OTEL_EXPORTER_OTLP_HEADERS' => 'x-key=abc'], 'orders', false);
        $this->assertSame('http://collector:4318', $s['endpoint']);
        $this->assertSame(['x-key' => 'abc'], $s['headers']);
        $this->assertNull(Tracing::settings([], 'orders', true)['endpoint'], 'no collector: tracing stays local');
        foreach ([[['OTEL_EXPORTER_OTLP_ENDPOINT' => 'http://collector.example:4318'], true], [['OTEL_EXPORTER_OTLP_ENDPOINT' => 'https://u:p@c:4318'], false],
            [['OTEL_EXPORTER_OTLP_PROTOCOL' => 'grpc'], false], [['OTEL_EXPORTER_OTLP_HEADERS' => 'bad header'], false]] as [$env, $production]) {
            try {
                Tracing::settings($env, 'orders', $production);
                $this->fail('accepted: ' . json_encode($env));
            } catch (ConfigurationException) {
                $this->addToAssertionCount(1);
            }
        }
        $this->assertFalse(Tracing::settings(['PSO_OTEL_TRACES' => 'false'], 'o', false)['enabled']);
    }
}
