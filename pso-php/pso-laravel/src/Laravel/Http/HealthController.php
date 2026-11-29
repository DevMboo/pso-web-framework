<?php

declare(strict_types=1);

namespace Pso\Laravel\Http;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Response;
use Illuminate\Support\Facades\DB;
use Pso\Laravel\Metrics;
use Pso\Settings\PsoSettings;

/** /health/live, /health/ready (database when configured; the broker is the worker's concern) and /metrics: public, outside the prefix. */
final class HealthController
{
    public function live(): JsonResponse
    {
        return new JsonResponse(['status' => 'UP']);
    }

    public function ready(PsoSettings $settings): JsonResponse
    {
        $checks = [];
        $ok = true;
        if ($settings->database['user'] !== '' || config('database.default') !== null) {
            try {
                DB::connection()->select('select 1');
                $checks['database'] = ['status' => 'UP', 'detail' => (string) DB::connection()->getDriverName()];
            } catch (\Throwable $e) {
                $checks['database'] = ['status' => 'DOWN', 'detail' => (new \ReflectionClass($e))->getShortName()];
                $ok = false;
            }
        }
        return new JsonResponse(['status' => $ok ? 'UP' : 'DOWN', 'checks' => (object) $checks], $ok ? 200 : 503);
    }

    public function metrics(Metrics $metrics): Response
    {
        return new Response($metrics->render(), 200, ['Content-Type' => 'text/plain; version=0.0.4']);
    }
}
