<?php

declare(strict_types=1);

namespace Pso\Laravel\Console;

use Illuminate\Console\Command;
use Pso\Laravel\Outbox;

/**
 * php artisan pso:outbox-failed — lists the outbox rows the relay gave up on: id, channel, attempts, error class and when. Never the stored
 * envelope (it holds the payload). Replay them with php artisan pso:outbox-replay.
 */
final class OutboxFailedCommand extends Command
{
    protected $signature = 'pso:outbox-failed {--limit=100 : how many rows, oldest first}';
    protected $description = 'List the failed rows of the PSO transactional outbox';

    public function handle(Outbox $outbox): int
    {
        $rows = $outbox->failed(max(1, (int) $this->option('limit')));
        foreach ($rows as $r) {
            $this->line(sprintf("%s\t%s\tattempts=%d\terror=%s\tfailed_at=%s", $r['id'], $r['channel'], $r['attempts'], $r['last_error'] ?? '-', $r['failed_at'] ?? '-'));
        }
        $this->line(sprintf('%d failed outbox event(s)', count($rows)));
        return self::SUCCESS;
    }
}
