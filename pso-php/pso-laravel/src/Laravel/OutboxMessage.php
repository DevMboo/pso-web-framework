<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Illuminate\Database\Eloquent\Model;

/**
 * A row of pso_outbox.
 *
 * @property string $id
 * @property string $channel
 * @property string|null $event_key
 * @property string $envelope
 * @property int $attempts
 */
final class OutboxMessage extends Model
{
    protected $table = 'pso_outbox';
    protected $keyType = 'string';
    public $incrementing = false;
    public $timestamps = false;
    protected $guarded = [];
    protected $casts = ['attempts' => 'integer'];
}
