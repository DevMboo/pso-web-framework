<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Pso\Observability\Tracing;

use Illuminate\Contracts\Cache\Factory as CacheFactory;
use Illuminate\Support\Facades\Route;
use Illuminate\Support\ServiceProvider;
use Monolog\Handler\StreamHandler;
use Pso\Dispatch\Adapter;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\IdempotencyStore;
use Pso\Dispatch\KafkaAdapter;
use Pso\Dispatch\MemoryAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Dispatch\RabbitMqAdapter;
use Pso\Dispatch\RedisIdempotencyStore;
use Pso\Dispatch\RedisStreamsAdapter;
use Pso\Dispatch\BacklogSampler;
use Pso\Laravel\Console\DispatchBacklogCommand;
use Pso\Laravel\Console\OutboxFailedCommand;
use Pso\Observability\LogExport;
use Pso\Observability\OtlpLogTap;
use Pso\Laravel\Console\OutboxReplayCommand;
use Pso\Laravel\Console\ServeCommand;
use Pso\Laravel\Console\WorkCommand;
use Pso\Laravel\Http\HealthController;
use Pso\Observability\PsoJsonFormatter;
use Pso\Observability\PsoLogProcessor;
use Pso\RateLimit\CacheBucketStore;
use Pso\RateLimit\TokenBuckets;
use Pso\Security\JwtVerifier;
use Pso\Security\TokenChecks;
use Pso\Settings\PsoSettings;

/**
 * The PSO capabilities of a Laravel service, registered in the container from the PSO environment: settings, the JWT verifier, rate-limit
 * buckets in the shared cache, the outbound service client, Dispatch (publisher, outbox, the pso:work worker), the "pso" log channel and
 * the probes /health/live, /health/ready and /metrics (outside the service prefix).
 */
final class PsoServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->app->singleton(PsoSettings::class, function () {
            $s = PsoSettings::fromEnvironment(null, str_replace('_', '-', strtolower((string) config('app.name', 'service'))));
            $env = array_map('strval', array_filter(getenv(), 'is_string'));
            $otel = Tracing::settings($env, $s->service, $s->production());
            BacklogSampler::settings($env); // PSO_DISPATCH_BACKLOG_*: a bad value stops the application here too
            Tracing::configure($otel);
            LogExport::configure($otel); // PSO_OTEL_LOGS=true with an endpoint; otherwise nothing is installed
            return $s;
        });
        $this->app->singleton(JwtVerifier::class, function ($app) {
            $jwt = $app->make(PsoSettings::class)->jwt;
            return new JwtVerifier($jwt, null, TokenChecks::shared($jwt, $app->make('log'))); // shared: a long-running worker keeps its cache
        });
        $this->app->singleton(TokenBuckets::class, fn ($app) => new TokenBuckets(new CacheBucketStore($app->make(CacheFactory::class)->store(config('pso.rate_limit_store')))));
        $this->app->singleton(ServiceClient::class, fn ($app) => new ServiceClient($app->make(PsoSettings::class), null, $app->make('log')));
        $this->app->singleton(Metrics::class, fn ($app) => new Metrics($app->make(CacheFactory::class)->store(config('pso.metrics_store')), $app->make(PsoSettings::class)->service));
        $this->app->singleton(Adapter::class, function ($app): Adapter {
            $d = $app->make(PsoSettings::class)->dispatch;
            return match ($d['provider']) {
                'redis' => new RedisStreamsAdapter($d['redisUrl'], log: $app->make('log')),
                'rabbitmq' => new RabbitMqAdapter($d['rabbitmqUrl'], $d['exchangePrefix']),
                'kafka' => new KafkaAdapter($d['kafkaBrokers'], $app->make(PsoSettings::class)->service),
                default => new MemoryAdapter(),
            };
        });
        $this->app->singleton(IdempotencyStore::class, function ($app): IdempotencyStore {
            $d = $app->make(PsoSettings::class)->dispatch;
            return $d['idempotencyStore'] === 'redis' ? new RedisIdempotencyStore($d['idempotencyRedisUrl']) : new MemoryIdempotencyStore();
        });
        $this->app->singleton(Dispatcher::class, function ($app): Dispatcher {
            $s = $app->make(PsoSettings::class);
            if (!$s->dispatch['enabled']) {
                throw new \Pso\Dispatch\DispatchException('PSO_DISPATCH_DISABLED', 'Dispatch is disabled for this service (PSO_DISPATCH_ENABLED=false)');
            }
            return new Dispatcher($s->service, $s->dispatch, $app->make(Adapter::class), EventRegistry::fromDirectory(base_path('dispatch')), $app->make(IdempotencyStore::class), $app->make('log'));
        });
        $this->app->singleton(Outbox::class, fn ($app) => new Outbox(fn () => $app->make(Dispatcher::class), fn () => $app->make(\Psr\Log\LoggerInterface::class)));
        $this->app->singleton(Handlers::class);
        $this->mergeConfigFrom(__DIR__ . '/../../config/pso.php', 'pso');
    }

    public function boot(): void
    {
        $settings = $this->app->make(PsoSettings::class); // an invalid configuration stops the application here, with every problem listed
        config(['logging.channels.pso' => ['driver' => 'monolog', 'handler' => StreamHandler::class, 'with' => ['stream' => 'php://stderr'],
            'formatter' => $settings->logFormat === 'json' ? PsoJsonFormatter::class : null,
            'processors' => [['processor' => PsoLogProcessor::class, 'with' => ['service' => $settings->service]]], 'level' => $settings->logLevel]
            // PSO_OTEL_LOGS=true: the printed lines are exported too, after the same processors (redaction)
            + (LogExport::enabled() ? ['tap' => [OtlpLogTap::class . ':' . $settings->logLevel]] : [])]);
        $this->loadMigrationsFrom(__DIR__ . '/../../database/migrations');
        Route::get('/health/live', [HealthController::class, 'live'])->name('pso.live');
        Route::get('/health/ready', [HealthController::class, 'ready'])->name('pso.ready');
        Route::get('/metrics', [HealthController::class, 'metrics'])->name('pso.metrics');
        if ($this->app->runningInConsole()) {
            $this->commands([WorkCommand::class, ServeCommand::class, OutboxFailedCommand::class, OutboxReplayCommand::class, DispatchBacklogCommand::class]);
            $this->publishes([__DIR__ . '/../../config/pso.php' => config_path('pso.php')], 'pso-config');
        }
    }
}
