<?php

declare(strict_types=1);

namespace Pso\Testing;

use Illuminate\Contracts\Foundation\Application;
use Pso\Dispatch\Adapter;
use Pso\Dispatch\Envelope;
use Pso\Dispatch\MemoryAdapter;

/**
 * Laravel services: the application's REAL Dispatcher (its settings, declared events, schemas, envelope) publishing to the in-process
 * test adapter instead of a broker, with publication assertions. Broker behaviour belongs to integration tests.
 */
final class TestDispatch
{
    private function __construct(public readonly MemoryAdapter $adapter)
    {
    }

    public static function install(Application $app): self
    {
        $memory = new MemoryAdapter();
        $app->instance(Adapter::class, $memory);
        $app->forgetInstance(\Pso\Dispatch\Dispatcher::class);
        return new self($memory);
    }

    /** @return list<array{channel: string, envelope: Envelope, headers: array<string, string>}> every event published (dead letters excluded) */
    public function published(): array
    {
        $out = [];
        foreach ($this->adapter->published as $m) {
            if (!str_ends_with($m['channel'], '.dlq')) {
                $out[] = ['channel' => $m['channel'], 'envelope' => Envelope::parse($m['body']), 'headers' => $m['headers']];
            }
        }
        return $out;
    }

    /** @param array<string, mixed>|null $payload */
    public function assertPublished(string $type, ?array $payload = null, int $times = 1): void
    {
        $hits = array_values(array_filter($this->published(), fn (array $e) => $e['envelope']->type === $type));
        if (count($hits) !== $times) {
            throw new PsoAssertionFailedError("expected {$times} \"{$type}\" event(s), " . count($hits) . ' published', $times, count($hits), [['path' => "events[type={$type}].length", 'kind' => 'changed', 'expected' => (string) $times, 'actual' => (string) count($hits)]]);
        }
        if ($payload !== null) {
            $got = json_decode((string) json_encode(end($hits)['envelope']->payload), true);
            $view = array_intersect_key(is_array($got) ? $got : [], $payload);
            $d = array_map(fn (array $x) => ['path' => '$.payload' . substr($x['path'], 1)] + $x, Diff::values($payload, $view));
            if ($d) {
                throw new PsoAssertionFailedError("the payload of \"{$type}\" is not the expected one", $payload, $got, $d);
            }
        }
    }

    public function assertNothingPublished(?string $type = null): void
    {
        $hits = array_filter($this->published(), fn (array $e) => $type === null || $e['envelope']->type === $type);
        if ($hits) {
            throw new PsoAssertionFailedError('expected no ' . ($type ? "\"{$type}\" " : '') . 'event, ' . count($hits) . ' published', 0, array_map(fn (array $e) => $e['envelope']->type, array_values($hits)));
        }
    }
}
