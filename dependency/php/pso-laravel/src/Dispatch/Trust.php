<?php

declare(strict_types=1);

namespace Pso\Dispatch;

/**
 * Publisher authentication: x-pso-signature: v1=base64url(HMAC-SHA256(key, channel + "\n" + exact envelope bytes)), no padding. The consumer
 * looks the key up by the source the envelope CLAIMS, so a service holding only its own key cannot sign for another one.
 */
final class Trust
{
    public const HEADER = 'x-pso-signature';
    public const MIN_KEY_LENGTH = 32;

    /** @param array<string, list<string>> $keys verification keys by source service */
    public function __construct(public readonly string $mode = 'off', public readonly ?string $signingKey = null, public readonly array $keys = [])
    {
    }

    private static function mac(string $key, string $channel, string $body): string
    {
        return hash_hmac('sha256', $channel . "\n" . $body, $key, true);
    }

    public static function sign(string $key, string $channel, string $body): string
    {
        return 'v1=' . rtrim(strtr(base64_encode(self::mac($key, $channel, $body)), '+/', '-_'), '=');
    }

    /** verified | unsigned | unknown-source | invalid */
    public function verify(string $channel, string $body, ?string $header, string $claimedSource): string
    {
        if ($header === null || $header === '') {
            return 'unsigned';
        }
        $keys = $this->keys[$claimedSource] ?? [];
        if (!$keys) {
            return 'unknown-source';
        }
        if (!str_starts_with($header, 'v1=') || strlen($header) > 200) {
            return 'invalid';
        }
        $raw = substr($header, 3);
        if (preg_match('/^[A-Za-z0-9_-]*$/D', $raw) !== 1) {
            return 'invalid';
        }
        $got = base64_decode(strtr($raw, '-_', '+/') . str_repeat('=', (4 - strlen($raw) % 4) % 4), true);
        if ($got === false || strlen($got) !== 32) {
            return 'invalid';
        }
        foreach ($keys as $k) {
            if (hash_equals(self::mac($k, $channel, $body), $got)) {
                return 'verified';
            }
        }
        return 'invalid';
    }

    public static function isServiceName(string $s): bool
    {
        return strlen($s) <= 100 && preg_match('/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/D', $s) === 1;
    }

    /**
     * May the service named by an envelope publish this event type? A signature proves WHO sent a message, not that the sender owns the
     * event: the declaration names its publisher (from): only that service; the envelope names this service itself: only an event it
     * publishes; otherwise any service whose signature verifies. Identical in every runtime (support/fixtures/contracts/dispatch/producers.json).
     */
    public static function producerAllowed(string $self, EventDecl $decl, string $claimedSource): bool
    {
        if ($decl->from !== null) {
            return $decl->from === $claimedSource;
        }
        return $claimedSource !== $self || $decl->publish;
    }

    /**
     * PSO_DISPATCH_SIGNING_KEY and PSO_DISPATCH_TRUST_KEY_<SERVICE> (comma separated while rotating).
     *
     * @param array<string, string> $env
     * @param list<string> $problems
     */
    public static function load(array $env, string $ownSource, string $mode, array &$problems): self
    {
        $keys = [];
        $add = function (string $source, array $values, string $variable) use (&$keys, &$problems): void {
            foreach ($values as $k) {
                if (strlen($k) < self::MIN_KEY_LENGTH) {
                    $problems[] = "{$variable} must be at least " . self::MIN_KEY_LENGTH . ' characters (use a random value, for example 32 bytes in base64)';
                    return;
                }
            }
            $keys[$source] = array_merge($keys[$source] ?? [], $values);
        };
        $signing = trim((string) ($env['PSO_DISPATCH_SIGNING_KEY'] ?? ''));
        if ($signing !== '') {
            $add($ownSource, [$signing], 'PSO_DISPATCH_SIGNING_KEY');
        }
        foreach ($env as $name => $value) {
            if (!str_starts_with((string) $name, 'PSO_DISPATCH_TRUST_KEY_') || $value === '') {
                continue;
            }
            $source = str_replace('_', '-', strtolower(substr((string) $name, strlen('PSO_DISPATCH_TRUST_KEY_'))));
            if (preg_match('/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/D', $source) !== 1) {
                $problems[] = "{$name} does not name a service (PSO_DISPATCH_TRUST_KEY_<SERVICE>)";
                continue;
            }
            $add($source, array_values(array_filter(array_map('trim', explode(',', (string) $value)), fn ($x) => $x !== '')), (string) $name);
        }
        return new self($mode, $signing !== '' && strlen($signing) >= self::MIN_KEY_LENGTH ? $signing : null, $keys);
    }
}
