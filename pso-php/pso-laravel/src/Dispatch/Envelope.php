<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Pso\Json\Canonical;
use stdClass;

/** The canonical PSO Dispatch envelope (version 1): identical bytes in every runtime. */
final class Envelope
{
    public const MAX_BYTES = 1_048_576;
    private const MAX_META = 256;
    private const MAX_DEPTH = 32;
    private const FIELDS = ['envelopeVersion', 'id', 'type', 'version', 'source', 'occurredAt', 'correlationId', 'causationId', 'trace', 'contentType', 'payload'];
    // D: "$" is the end of the subject only (PCRE also accepts a final newline without it; ECMAScript does not)
    private const ID = '/^[A-Za-z0-9._:-]{1,128}$/D';
    private const TYPE = '/^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/D';
    private const SOURCE = '/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/D';
    private const TIME = '/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/D';
    private const TRACE = '/^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/D';
    private const CHANNEL = '/^[a-z][a-z0-9]*([._-][a-z0-9]+)*$/D';

    public function __construct(
        public readonly string $id,
        public readonly string $type,
        public readonly int $version,
        public readonly string $source,
        public readonly string $occurredAt,
        public readonly string $correlationId,
        public readonly mixed $payload,
        public readonly ?string $causationId = null,
        public readonly ?string $traceparent = null,
        public readonly ?string $tracestate = null,
    ) {
    }

    public static function isEventName(string $s): bool
    {
        return preg_match(self::TYPE, $s) === 1;
    }

    public static function isChannelName(string $s): bool
    {
        return strlen($s) <= 100 && preg_match(self::CHANNEL, $s) === 1;
    }

    /** RFC 3339, UTC, millisecond precision (what Date.toISOString writes). */
    public static function utcNow(): string
    {
        $t = new \DateTimeImmutable('now', new \DateTimeZone('UTC'));
        return $t->format('Y-m-d\TH:i:s.v\Z');
    }

    public static function create(string $type, int $version, string $source, mixed $payload, ?string $correlationId = null, ?string $causationId = null, ?string $traceparent = null, ?string $id = null): self
    {
        $e = new self($id ?? self::uuid(), $type, $version, $source, self::utcNow(), $correlationId ?? self::uuid(), Canonical::fromPhp($payload), $causationId, $traceparent);
        $bad = self::problems($e->toWire());
        if ($bad) {
            throw new DispatchException('PSO_DISPATCH_ENVELOPE_INVALID', 'invalid envelope: ' . implode('; ', $bad));
        }
        return $e;
    }

    public static function uuid(): string
    {
        $b = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }

    public function toWire(): stdClass
    {
        $o = new stdClass();
        $o->envelopeVersion = 1;
        $o->id = $this->id;
        $o->type = $this->type;
        $o->version = $this->version;
        $o->source = $this->source;
        $o->occurredAt = $this->occurredAt;
        $o->correlationId = $this->correlationId;
        if ($this->causationId !== null) {
            $o->causationId = $this->causationId;
        }
        if ($this->traceparent !== null) {
            $t = new stdClass();
            $t->traceparent = $this->traceparent;
            if ($this->tracestate !== null) {
                $t->tracestate = $this->tracestate;
            }
            $o->trace = $t;
        }
        $o->contentType = 'application/json';
        $o->payload = $this->payload;
        return $o;
    }

    /** Canonical bytes: envelope members in the fixed order, payload keys sorted (the bytes a signature covers). */
    public function serialize(): string
    {
        $w = $this->toWire();
        $bad = self::problems($w);
        if ($bad) {
            throw new DispatchException('PSO_DISPATCH_ENVELOPE_INVALID', 'invalid envelope: ' . implode('; ', $bad));
        }
        $payload = $w->payload;
        unset($w->payload);
        $head = Canonical::serialize($w);
        $text = substr($head, 0, -1) . ',"payload":' . Canonical::serialize($payload, true) . '}';
        if (strlen($text) > self::MAX_BYTES) {
            throw new DispatchException('PSO_DISPATCH_ENVELOPE_TOO_LARGE', 'envelope exceeds ' . self::MAX_BYTES . ' bytes');
        }
        return $text;
    }

    public static function parse(string $raw, int $maxBytes = self::MAX_BYTES): self
    {
        if (strlen($raw) > $maxBytes) {
            throw new DispatchException('PSO_DISPATCH_ENVELOPE_TOO_LARGE', "message exceeds {$maxBytes} bytes");
        }
        try {
            $v = Canonical::parse($raw);
        } catch (\InvalidArgumentException $e) {
            throw new DispatchException('PSO_DISPATCH_ENVELOPE_INVALID', 'message is not valid JSON', $e);
        }
        $bad = self::problems($v);
        if ($bad) {
            throw new DispatchException('PSO_DISPATCH_ENVELOPE_INVALID', 'invalid envelope: ' . implode('; ', $bad));
        }
        return new self($v->id, $v->type, (int) $v->version, $v->source, $v->occurredAt, $v->correlationId, $v->payload, $v->causationId ?? null, $v->trace->traceparent ?? null, $v->trace->tracestate ?? null);
    }

    private static function depth(mixed $v, int $d = 0): int
    {
        if ($d > self::MAX_DEPTH) {
            return $d;
        }
        $children = $v instanceof stdClass ? get_object_vars($v) : (is_array($v) ? $v : null);
        if ($children === null || $children === []) {
            return $d;
        }
        return max(array_map(fn ($x) => self::depth($x, $d + 1), array_values($children)));
    }

    public static function isInteger(mixed $v): bool
    {
        return is_int($v) || (is_float($v) && is_finite($v) && floor($v) == $v);
    }

    /** @return list<string> the problems of an envelope (empty when valid) */
    public static function problems(mixed $e): array
    {
        if (!$e instanceof stdClass) {
            return ['envelope must be a JSON object'];
        }
        $o = get_object_vars($e);
        $p = [];
        foreach (array_keys($o) as $k) {
            if (!in_array((string) $k, self::FIELDS, true)) {
                $p[] = "unknown field \"{$k}\"";
            }
        }
        if (!(array_key_exists('envelopeVersion', $o) && self::isInteger($o['envelopeVersion']) && $o['envelopeVersion'] == 1)) {
            $p[] = 'envelopeVersion must be 1';
        }
        $str = function (string $k, string $rx, bool $required = true) use ($o, &$p): void {
            if (!array_key_exists($k, $o)) {
                if ($required) {
                    $p[] = "{$k} is required";
                }
                return;
            }
            $v = $o[$k];
            if (!is_string($v) || Canonical::utf16Length($v) > self::MAX_META || preg_match($rx, $v) !== 1) {
                $p[] = "{$k} is invalid";
            }
        };
        $str('id', self::ID);
        $str('type', self::TYPE);
        $str('source', self::SOURCE);
        $str('occurredAt', self::TIME);
        $str('correlationId', self::ID);
        $str('causationId', self::ID, false);
        if (!array_key_exists('version', $o) || !self::isInteger($o['version']) || $o['version'] < 1) {
            $p[] = 'version must be an integer >= 1';
        }
        if (($o['contentType'] ?? null) !== 'application/json') {
            $p[] = 'contentType must be application/json';
        }
        if (!array_key_exists('payload', $o)) {
            $p[] = 'payload is required';
        } elseif (self::depth($o['payload']) > self::MAX_DEPTH) {
            $p[] = 'payload is nested too deeply';
        }
        if (array_key_exists('trace', $o)) {
            $t = $o['trace'];
            if (!$t instanceof stdClass) {
                $p[] = 'trace must be an object';
            } else {
                foreach (array_keys(get_object_vars($t)) as $k) {
                    if ($k !== 'traceparent' && $k !== 'tracestate') {
                        $p[] = "unknown trace field \"{$k}\"";
                    }
                }
                if (!isset($t->traceparent) || !is_string($t->traceparent) || preg_match(self::TRACE, $t->traceparent) !== 1) {
                    $p[] = 'trace.traceparent is invalid';
                }
                if (property_exists($t, 'tracestate') && (!is_string($t->tracestate) || Canonical::utf16Length($t->tracestate) > 512)) {
                    $p[] = 'trace.tracestate is invalid';
                }
            }
        }
        return $p;
    }
}
