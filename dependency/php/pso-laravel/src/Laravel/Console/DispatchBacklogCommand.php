<?php

declare(strict_types=1);

namespace Pso\Laravel\Console;

use Illuminate\Console\Command;
use Pso\Dispatch\BacklogProbe;
use Pso\Dispatch\BacklogSampler;
use Pso\Dispatch\Dispatcher;
use Pso\Laravel\Handlers;
use Pso\Laravel\Metrics;
use Pso\Settings\PsoSettings;

/**
 * php artisan pso:dispatch-backlog — consumer lag, pending and dead-letter depth of the consumer groups this service declares (Handlers),
 * asked of the broker now (BacklogSampler, PSO_DISPATCH_BACKLOG_TIMEOUT as the deadline), or with --cached the last sample the pso:work
 * worker published to /metrics. --json prints the snapshot document (the shape of the other runtimes' diagnostics `backlog`).
 */
final class DispatchBacklogCommand extends Command
{
    protected $signature = 'pso:dispatch-backlog {--json : print the snapshot as JSON} {--cached : the last sample of the pso:work worker instead of asking the broker}';
    protected $description = 'Show the consumer lag and dead-letter depth of this service\'s Dispatch consumer groups';

    public function handle(PsoSettings $settings, Handlers $handlers, Metrics $metrics): int
    {
        if (!$settings->dispatch['enabled']) {
            $this->error('Dispatch is disabled for this service (PSO_DISPATCH_ENABLED=false): there is no backlog');
            return self::FAILURE;
        }
        if ($this->option('cached')) {
            $snap = $metrics->lastBacklog();
            if ($snap === null) {
                $this->error('no sample: the pso:work worker has not published one (not running, PSO_DISPATCH_BACKLOG_INTERVAL=0s, or another metrics store)');
                return self::FAILURE;
            }
        } else {
            $d = $this->laravel->make(Dispatcher::class);
            if (!$d->adapter instanceof BacklogProbe) {
                $this->error("the {$d->adapter->provider()} transport cannot report consumer lag");
                return self::FAILURE;
            }
            $handlers->registerOn($d);
            $s = BacklogSampler::settings(array_map('strval', array_filter(getenv(), 'is_string')));
            $s['intervalMs'] = max(1000, $s['intervalMs']); // asked explicitly: answers even when the worker's sampling is off
            $snap = (new BacklogSampler($d->adapter, $d->adapter->provider(), BacklogSampler::targets($d), $s, (bool) ($settings->dispatch['deadLetter'] ?? true)))->sampleNow();
            $d->adapter->close();
        }
        if ($this->option('json')) {
            $this->line(json_encode($snap, JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT));
            return self::SUCCESS;
        }
        $c = fn (?int $v): string => $v === null ? '-' : (string) $v;
        $this->line("{$snap['provider']} sampled {$snap['sampledAt']} ({$snap['durationMs']} ms)");
        if ($snap['consumers'] === []) {
            $this->line('  no consumer group: this service only publishes');
        }
        foreach ($snap['consumers'] as $x) {
            $this->line("  lag {$c($x['lag'])}" . ($x['pending'] !== null ? "  pending {$x['pending']}" : '') . "  {$x['channel']} / {$x['group']}" . (isset($x['error']) ? "  ({$x['error']})" : ''));
        }
        foreach ($snap['deadLetters'] as $x) {
            $this->line("  dead-letter depth {$c($x['depth'])}  {$x['deadLetterChannel']}" . (isset($x['error']) ? "  ({$x['error']})" : ''));
        }
        return self::SUCCESS;
    }
}
