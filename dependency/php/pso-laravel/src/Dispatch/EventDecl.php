<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Pso\Json\Canonical;
use stdClass;

/** One declared event of dispatch/*.events.json (the format of every non-Node runtime). */
final class EventDecl
{
    /** @param list<int> $accepts */
    public function __construct(
        public readonly string $name,
        public readonly int $version,
        public readonly string $channel,
        public readonly ?stdClass $schema = null,
        public readonly string $compatibility = 'full',
        public readonly array $accepts = [],
        public readonly bool $publish = true,
        public readonly ?string $key = null,
        /** the service that publishes an event this service only consumes: with publisher authentication on, the only accepted source */
        public readonly ?string $from = null,
    ) {
    }

    /** The partition / ordering key: the dotted payload path $key names. */
    public function keyOf(mixed $payload): ?string
    {
        if ($this->key === null) {
            return null;
        }
        $v = $payload;
        foreach (explode('.', $this->key) as $part) {
            $v = $v instanceof stdClass && property_exists($v, $part) ? $v->{$part} : null;
        }
        if ($v === null || $v === '') {
            return null;
        }
        return is_string($v) ? $v : Canonical::serialize($v);
    }
}
