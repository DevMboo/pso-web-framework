<?php

declare(strict_types=1);

namespace Pso\Laravel\Console;

use Illuminate\Console\Command;
use Pso\Laravel\Outbox;

/**
 * php artisan pso:outbox-replay <id>... | --all — makes outbox rows the relay gave up on (failed_at set) pending again, so pso:work publishes
 * them with their original event id (at least once: consumers deduplicate on it). Only failed, unpublished rows are touched; a requested id
 * that is not failed (unknown, pending or already published) is named and the command fails. Database only: no network endpoint.
 */
final class OutboxReplayCommand extends Command
{
    protected $signature = 'pso:outbox-replay {id?* : the event ids of failed outbox rows} {--all : every failed row}';
    protected $description = 'Replay failed rows of the PSO transactional outbox (they become pending; pso:work publishes them)';

    public function handle(Outbox $outbox): int
    {
        /** @var list<string> $ids */
        $ids = (array) $this->argument('id');
        if ($this->option('all') === ($ids !== [])) {
            $this->error('give the event ids of failed rows, or --all (see php artisan pso:outbox-failed)');
            return self::INVALID;
        }
        $result = $outbox->replayFailed($this->option('all') ? null : $ids);
        $this->line(sprintf('replayed %d failed outbox event(s)%s', count($result['replayed']), $result['replayed'] ? ': ' . implode(', ', $result['replayed']) : ''));
        if ($result['skipped']) {
            $this->error('not replayed (not failed: unknown, pending or already published): ' . implode(', ', $result['skipped']));
            return self::FAILURE;
        }
        return self::SUCCESS;
    }
}
