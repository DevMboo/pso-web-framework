<?php

declare(strict_types=1);

namespace Pso\Laravel\Console;

use Illuminate\Console\Command;
use Psr\Log\LoggerInterface;
use Pso\Dispatch\BacklogProbe;
use Pso\Dispatch\BacklogSampler;
use Pso\Dispatch\Dispatcher;
use Pso\Laravel\Handlers;
use Pso\Laravel\Metrics;
use Pso\Laravel\Outbox;
use Pso\Observability\LogExport;
use Pso\Observability\Tracing;
use Pso\Settings\PsoSettings;

/**
 * php artisan pso:work — the Dispatch worker of a Laravel service: the consumers registered with Handlers and the transactional-outbox relay.
 * It stops gracefully on SIGTERM / SIGINT (ext-pcntl): no new deliveries, the message in progress finishes, nothing unacknowledged is lost
 * (the broker redelivers it). The PSO infrastructure runs it as the <service>-worker container of the same image.
 */
final class WorkCommand extends Command
{
    protected $signature = 'pso:work {--no-relay : do not relay the transactional outbox} {--no-consumers : relay only} {--once : one pass, then exit (tests)}';
    protected $description = 'Run the PSO Dispatch consumers and the outbox relay of this service';

    public function handle(PsoSettings $settings, Handlers $handlers, LoggerInterface $log): int
    {
        if (!$settings->dispatch['enabled']) {
            $this->error('Dispatch is disabled for this service (PSO_DISPATCH_ENABLED=false): there is nothing to run');
            return self::FAILURE;
        }
        $d = $this->laravel->make(Dispatcher::class);
        $consume = !$this->option('no-consumers');
        $relay = !$this->option('no-relay') && $settings->dispatch['outboxEnabled'];
        if ($consume) {
            $handlers->registerOn($d);
        }
        if (function_exists('pcntl_async_signals')) {
            pcntl_async_signals(true);
            foreach ([SIGTERM, SIGINT] as $sig) {
                pcntl_signal($sig, function () use ($d, $log): void {
                    $log->info('worker stopping');
                    $d->stop();
                });
            }
        }
        $log->info('worker started', ['consumers' => array_column($d->consumers(), 'type'), 'relay' => $relay, 'provider' => $d->adapter->provider()]);
        $lastRelay = 0.0;
        $ticks = 0;
        // consumer lag / dead-letter depth: sampled here, between polls (never on the message path), published to /metrics through the
        // shared metrics store; PSO_DISPATCH_BACKLOG_INTERVAL=0s turns it off
        $backlog = $consume && $d->adapter instanceof BacklogProbe ? BacklogSampler::settings(array_map('strval', array_filter(getenv(), 'is_string'))) : null;
        $sampler = $backlog !== null && $backlog['intervalMs'] > 0
            ? new BacklogSampler($d->adapter, $d->adapter->provider(), BacklogSampler::targets($d), $backlog, (bool) ($settings->dispatch['deadLetter'] ?? true)) : null;
        $metrics = $sampler !== null ? $this->laravel->make(Metrics::class) : null;
        $lastLogFlush = microtime(true);
        $tick = function () use ($d, $relay, $settings, &$lastRelay, &$ticks, $sampler, $backlog, $metrics, &$lastLogFlush): void {
            if ($this->option('once') && ++$ticks > 1) {
                $d->stop(); // --once: one relay pass and one poll of every subscription, then exit
                return;
            }
            if ($sampler !== null && ($snap = $sampler->tick()) !== null) {
                $metrics->backlog($snap, max(60, intdiv(3 * $backlog['intervalMs'] + $backlog['timeoutMs'], 1000)));
            }
            if (microtime(true) - $lastLogFlush >= 5.0) { // log lines written outside a message (PHP has no background exporter)
                $lastLogFlush = microtime(true);
                LogExport::flush();
            }
            if ($relay && (microtime(true) - $lastRelay) * 1000 >= $settings->dispatch['outboxPollMs']) {
                $lastRelay = microtime(true);
                try {
                    while (Outbox::relayOnce($d, $settings->dispatch['outboxBatchSize'], $settings->dispatch['outboxMaxAttempts']) >= $settings->dispatch['outboxBatchSize']) {
                        // a full batch: more are pending
                    }
                } catch (\Throwable $e) {
                    $this->laravel->make(LoggerInterface::class)->warning('outbox relay pass failed', ['error' => (new \ReflectionClass($e))->getShortName()]);
                }
            }
        };
        if ($consume && $d->consumers()) {
            $d->work($tick);
        } else {
            while (!$d->stopping()) {
                $tick();
                usleep(200_000);
            }
        }
        $d->adapter->close();
        $log->info('worker stopped');
        Tracing::flush();
        return self::SUCCESS;
    }
}
