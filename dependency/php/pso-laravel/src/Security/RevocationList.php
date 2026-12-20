<?php

declare(strict_types=1);

namespace Pso\Security;

/**
 * The PSO revocation list (contract: support/fixtures/contracts/revocation/cases.json). A JSON object with the optional keys "jti" (token ids,
 * exact and case-sensitive) and "subjects" ({sub, issuedBefore}: every token of that subject issued strictly before the cut-off, or without a
 * numeric iat, is revoked). Anything else is refused as a whole: a list is never half-applied.
 */
final class RevocationList
{
    public const MAX_FILE_BYTES = 4 * 1024 * 1024;
    public const MAX_JTI = 100_000;
    public const MAX_SUBJECTS = 10_000;
    public const MAX_VALUE_CHARS = 512;

    /**
     * @param array<string, true> $jti
     * @param array<string, float> $subjects sub => cut-off (epoch seconds)
     */
    private function __construct(private readonly array $jti, private readonly array $subjects)
    {
    }

    public static function empty(): self
    {
        return new self([], []);
    }

    /** @throws \InvalidArgumentException with a reason that never quotes the file's content */
    public static function parse(string $json): self
    {
        if (strlen($json) > self::MAX_FILE_BYTES) {
            throw new \InvalidArgumentException('the revocation file is larger than 4 MiB');
        }
        try {
            $doc = json_decode($json, false, 16, JSON_THROW_ON_ERROR | JSON_BIGINT_AS_STRING);
        } catch (\JsonException) {
            throw new \InvalidArgumentException('the revocation file is not JSON');
        }
        if (!$doc instanceof \stdClass) {
            throw new \InvalidArgumentException('the revocation file must be a JSON object');
        }
        $props = get_object_vars($doc);
        if (array_diff(array_keys($props), ['jti', 'subjects']) !== []) {
            throw new \InvalidArgumentException('the revocation file allows only the keys "jti" and "subjects"');
        }
        $jti = [];
        if (array_key_exists('jti', $props)) {
            if (!is_array($props['jti']) || !array_is_list($props['jti']) || count($props['jti']) > self::MAX_JTI) {
                throw new \InvalidArgumentException('"jti" must be a list of at most 100000 strings');
            }
            foreach ($props['jti'] as $id) {
                if (!self::value($id)) {
                    throw new \InvalidArgumentException('"jti" entries must be non-empty strings of at most 512 characters');
                }
                $jti[$id] = true;
            }
        }
        $subjects = [];
        if (array_key_exists('subjects', $props)) {
            if (!is_array($props['subjects']) || !array_is_list($props['subjects']) || count($props['subjects']) > self::MAX_SUBJECTS) {
                throw new \InvalidArgumentException('"subjects" must be a list of at most 10000 entries');
            }
            foreach ($props['subjects'] as $i => $entry) {
                $fields = $entry instanceof \stdClass ? get_object_vars($entry) : null;
                if ($fields === null || count($fields) !== 2 || !array_key_exists('sub', $fields) || !array_key_exists('issuedBefore', $fields)) {
                    throw new \InvalidArgumentException("subjects[{$i}] must be an object with exactly the keys \"sub\" and \"issuedBefore\"");
                }
                if (!self::value($fields['sub'])) {
                    throw new \InvalidArgumentException("subjects[{$i}].sub must be a non-empty string of at most 512 characters");
                }
                $cut = self::instant($fields['issuedBefore']);
                if ($cut === null) {
                    throw new \InvalidArgumentException("subjects[{$i}].issuedBefore must be epoch seconds (an integer) or an RFC 3339 date-time with a zone");
                }
                $subjects[$fields['sub']] = max($cut, $subjects[$fields['sub']] ?? -INF); // a repeated subject: the latest cut-off applies
            }
        }
        return new self($jti, $subjects);
    }

    /** @throws \InvalidArgumentException */
    public static function parseFile(string $path): self
    {
        clearstatcache(true, $path);
        if (!is_file($path) || !is_readable($path)) {
            throw new \InvalidArgumentException('the revocation file does not exist or cannot be read');
        }
        $size = @filesize($path);
        if ($size === false || $size > self::MAX_FILE_BYTES) {
            throw new \InvalidArgumentException('the revocation file is larger than 4 MiB');
        }
        $json = @file_get_contents($path, false, null, 0, self::MAX_FILE_BYTES + 1);
        if ($json === false) {
            throw new \InvalidArgumentException('the revocation file cannot be read');
        }
        return self::parse($json);
    }

    private static function value(mixed $v): bool
    {
        return is_string($v) && $v !== '' && mb_strlen($v, 'UTF-8') <= self::MAX_VALUE_CHARS;
    }

    private static function instant(mixed $v): ?float
    {
        if (is_int($v)) {
            return (float) $v;
        }
        if (!is_string($v) || preg_match('/^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?([Zz]|[+-]\d{2}:\d{2})$/D', $v, $m) !== 1) {
            return null;
        }
        [, $y, $mo, $d, $h, $mi, $s] = array_map('intval', array_slice($m, 0, 7));
        if (!checkdate($mo, $d, $y) || $h > 23 || $mi > 59 || $s > 60) {
            return null;
        }
        $zone = strtoupper($m[8]) === 'Z' ? '+00:00' : $m[8];
        $t = \DateTimeImmutable::createFromFormat('!Y-m-d H:i:sP', sprintf('%04d-%02d-%02d %02d:%02d:%02d%s', $y, $mo, $d, $h, $mi, min($s, 59), $zone));
        if ($t === false) {
            return null;
        }
        return (float) $t->getTimestamp() + (isset($m[7]) && $m[7] !== '' ? (float) ('0' . $m[7]) : 0.0);
    }

    /** @param array<string, mixed> $claims the claims of a token that passed the local validation */
    public function revoked(array $claims): bool
    {
        $jti = $claims['jti'] ?? null;
        if (is_string($jti) && isset($this->jti[$jti])) {
            return true;
        }
        $sub = $claims['sub'] ?? null;
        if (!is_string($sub) || !isset($this->subjects[$sub])) {
            return false;
        }
        $iat = $claims['iat'] ?? null;
        return !(is_int($iat) || is_float($iat)) || $iat < $this->subjects[$sub];
    }

    public function size(): int
    {
        return count($this->jti) + count($this->subjects);
    }
}
