<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Closure;
use Illuminate\Support\Facades\DB;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\DispatchException;
use Pso\Dispatch\Envelope;
use Psr\Log\LoggerInterface;

/**
 * The transactional outbox (table pso_outbox, the one of every runtime). publish() stores the event in the CURRENT database transaction,
 * so it commits or rolls back with the data; the pso:work worker relays it and marks it published only after the broker acknowledged it.
 * Never lost once committed; possibly published twice (same event id) after a crash between acknowledgement and update.
 */
final class Outbox
{
    /**
     * @param Closure(): Dispatcher $dispatcher
     * @param (Closure(): LoggerInterface)|null $log where the audit line of a replay goes
     */
    public function __construct(private readonly Closure $dispatcher, private readonly ?Closure $log = null)
    {
    }

    /**
     * The rows the relay gave up on (failed_at set), oldest first. Never the envelope: it holds the payload.
     * @return list<array{id: string, channel: string, attempts: int, last_error: ?string, created_at: ?string, failed_at: ?string}>
     */
    public function failed(int $limit = 100): array
    {
        return OutboxMessage::query()->whereNotNull('failed_at')->whereNull('published_at')->orderBy('failed_at')->limit($limit)
            ->get(['id', 'channel', 'attempts', 'last_error', 'created_at', 'failed_at'])
            ->map(fn (OutboxMessage $r): array => ['id' => (string) $r->id, 'channel' => (string) $r->channel, 'attempts' => (int) $r->attempts,
                'last_error' => $r->last_error, 'created_at' => $r->created_at === null ? null : (string) $r->created_at, 'failed_at' => $r->failed_at === null ? null : (string) $r->failed_at])
            ->all();
    }

    /**
     * Makes failed rows pending again (attempts 0, last_error and failed_at cleared, due now) so pso:work publishes them with their original
     * event id (at least once, as always). $ids null replays every failed row; otherwise only those ids, and only if they are failed and
     * unpublished: any other id is returned in "skipped" and left untouched. php artisan pso:outbox-replay is the command.
     * @param list<string>|null $ids
     * @return array{replayed: list<string>, skipped: list<string>}
     */
    public function replayFailed(?array $ids = null): array
    {
        $requested = $ids === null ? null : array_values(array_unique(array_map('strval', $ids)));
        $failedRows = fn () => OutboxMessage::query()->whereNotNull('failed_at')->whereNull('published_at');
        $found = DB::transaction(function () use ($requested, $failedRows): array {
            $found = [];
            if ($requested === null) {
                $found = $failedRows()->lockForUpdate()->pluck('id')->all();
            } else {
                foreach (array_chunk($requested, 500) as $chunk) {
                    $found = array_merge($found, $failedRows()->whereIn('id', $chunk)->lockForUpdate()->pluck('id')->all());
                }
            }
            foreach (array_chunk($found, 500) as $chunk) {
                $failedRows()->whereIn('id', $chunk)->update(['attempts' => 0, 'last_error' => null, 'failed_at' => null, 'next_attempt_at' => gmdate('Y-m-d H:i:s')]);
            }
            return array_map('strval', $found);
        });
        sort($found);
        $skipped = $requested === null ? [] : array_values(array_diff($requested, $found));
        sort($skipped);
        if ($this->log !== null) {
            ($this->log)()->warning('outbox events replayed by an operator', ['replayed' => $found, 'count' => count($found), 'skipped' => $skipped, 'scope' => $requested === null ? 'all failed' : 'ids']);
        }
        return ['replayed' => $found, 'skipped' => $skipped];
    }

    /** @return string the event id (consumers deduplicate on it) */
    public function publish(string $type, mixed $payload, ?string $key = null, ?string $causationId = null): string
    {
        if (DB::transactionLevel() === 0) {
            throw new DispatchException('PSO_DISPATCH_OUTBOX_TRANSACTION', "outbox publish(\"{$type}\") must run inside DB::transaction(): the event must commit with the data");
        }
        $p = ($this->dispatcher)()->prepare($type, $payload, null, $causationId, $key);
        $now = gmdate('Y-m-d H:i:s');
        OutboxMessage::query()->insert(['id' => $p->envelope->id, 'channel' => $p->channel, 'event_key' => $p->key, 'envelope' => $p->body, 'created_at' => $now, 'attempts' => 0, 'next_attempt_at' => $now]);
        return $p->envelope->id;
    }

    /**
     * A durable PSO Channels event stored in the current transaction (relayed at least once, delivered to browsers by the orchestrator).
     * @param array<string, mixed>|object $payload
     * @return string the channel event id
     */
    public function publishChannel(string $channel, string $type, mixed $payload, ?string $id = null): string
    {
        $d = ($this->dispatcher)();
        $m = \Pso\Dispatch\ChannelMessage::build($d->source, $channel, $type, $payload, $id);
        $this->publish(\Pso\Dispatch\ChannelMessage::DISPATCH_EVENT, $m, $channel);
        return $m['id'];
    }

    /** One relay pass in one transaction; rows are locked with FOR UPDATE SKIP LOCKED where the database supports it. */
    public static function relayOnce(Dispatcher $d, int $batch = 50, int $maxAttempts = 20): int
    {
        return DB::transaction(function () use ($d, $batch, $maxAttempts): int {
            $q = OutboxMessage::query()->whereNull('published_at')->whereNull('failed_at')->where('next_attempt_at', '<=', gmdate('Y-m-d H:i:s'))->orderBy('created_at')->limit($batch);
            $rows = DB::connection()->getDriverName() === 'pgsql' ? $q->lock('for update skip locked')->get() : $q->get();
            $done = 0;
            foreach ($rows as $r) {
                try {
                    $type = Envelope::parse($r->envelope)->type;
                    $d->adapter->publishRaw($r->channel, $r->envelope, $r->event_key, $d->signatureHeaders($r->channel, $r->envelope), $r->id, $type);
                    OutboxMessage::query()->where('id', $r->id)->update(['published_at' => gmdate('Y-m-d H:i:s'), 'last_error' => null]);
                    $done++;
                } catch (\Throwable $e) {
                    $attempts = $r->attempts + 1;
                    $giveUp = $attempts >= $maxAttempts;
                    OutboxMessage::query()->where('id', $r->id)->update(['attempts' => $attempts, 'last_error' => substr((new \ReflectionClass($e))->getShortName(), 0, 200)]
                        + ($giveUp ? ['failed_at' => gmdate('Y-m-d H:i:s')] : ['next_attempt_at' => gmdate('Y-m-d H:i:s', time() + (int) min(300, 2 * 2 ** min($attempts, 8)))]));
                }
            }
            return $done;
        });
    }
}
