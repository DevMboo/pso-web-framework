<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Illuminate\Contracts\Cache\Repository;
use Pso\Dispatch\BacklogSampler;

/**
 * Request counters in the Prometheus text format. PHP serves each request in its own state, so the counters live in the shared cache store
 * (config pso.metrics_store); nothing is pushed anywhere. The pso:work worker also writes its last Dispatch backlog sample there (consumer
 * lag, pending, dead-letter depth gauges).
 */
final class Metrics
{
    private const INDEX = 'pso:metrics:index';
    private const BACKLOG = 'pso:metrics:dispatch-backlog';

    public function __construct(private readonly Repository $cache, private readonly string $service)
    {
    }

    private function labels(array $ls): string
    {
        $all = ['service' => $this->service] + $ls;
        return '{' . implode(',', array_map(fn ($k, $v) => $k . '="' . str_replace(['\\', '"'], ['\\\\', '\\"'], (string) $v) . '"', array_keys($all), $all)) . '}';
    }

    private function add(string $series, float $by): void
    {
        $k = 'pso:metrics:' . hash('sha256', $series);
        if ($this->cache->get($k) === null) {
            $index = (array) $this->cache->get(self::INDEX, []);
            $index[$k] = $series;
            $this->cache->forever(self::INDEX, $index);
            $this->cache->forever($k, 0);
        }
        $this->cache->increment($k, (int) round($by * 1000)); // integer milli-units: increments are atomic in every store
    }

    public function request(string $method, string $route, int $status, float $seconds): void
    {
        try {
            $this->add('pso_http_requests_total' . $this->labels(['method' => $method, 'route' => $route, 'status' => (string) $status]), 1);
            $this->add('pso_http_request_duration_seconds_sum' . $this->labels(['method' => $method, 'route' => $route]), $seconds);
        } catch (\Throwable) {
            // metrics never fail a request
        }
    }

    public function render(): string
    {
        $out = '';
        foreach ((array) $this->cache->get(self::INDEX, []) as $k => $series) {
            $v = (int) $this->cache->get($k, 0) / 1000;
            $out .= $series . ' ' . (fmod($v, 1.0) === 0.0 ? (string) (int) $v : number_format($v, 6, '.', '')) . "\n";
        }
        try {
            $backlog = $this->cache->get(self::BACKLOG);
            if (is_array($backlog)) {
                $out .= BacklogSampler::prometheus($backlog);
            }
        } catch (\Throwable) {
            // the counters are still served
        }
        return $out;
    }

    /**
     * The last consumer lag / dead-letter depth sample of the pso:work worker (BacklogSampler), served by /metrics as gauges. It expires
     * after $ttlSeconds (a few intervals): a stopped worker leaves no stale numbers behind.
     */
    public function backlog(array $snapshot, int $ttlSeconds): void
    {
        try {
            $this->cache->put(self::BACKLOG, $snapshot, $ttlSeconds);
        } catch (\Throwable) {
            // metrics never fail the worker
        }
    }

    public function lastBacklog(): ?array
    {
        try {
            $b = $this->cache->get(self::BACKLOG);
            return is_array($b) ? $b : null;
        } catch (\Throwable) {
            return null;
        }
    }
}
