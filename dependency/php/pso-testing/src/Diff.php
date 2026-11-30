<?php

declare(strict_types=1);

namespace Pso\Testing;

/**
 * Expected-versus-actual comparison and redaction with the same semantics and output as the other PSO testing libraries. The structured
 * result travels in the failure message as one line, `PSO-DIFF: <base64url JSON>`, which `pso test` reads; PHPUnit shows the text above it.
 */
final class Diff
{
    public const MARKER = 'PSO-DIFF:';
    private const SENSITIVE_KEY = '/pass(word|wd)?|secret|token|api[-_]?key|authori[sz]ation|cookie|private[-_]?key|credential|client[-_]?secret|signing[-_]?key/i';

    public static function redact(string $text): string
    {
        $rules = [
            '/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/' => '[redacted private key]',
            '/\b(Bearer|Basic)\s+[A-Za-z0-9._~+\/=-]{8,}/' => '$1 [redacted]',
            '/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/' => '[redacted jwt]',
            '/("?(?:password|passwd|secret|token|access_token|refresh_token|id_token|client_secret|api[-_]?key|authorization)"?\s*[:=]\s*"?)(?!(?:Bearer|Basic) )[^"&,\s}]{1,512}/i' => '$1[redacted]',
            '/([a-z][a-z0-9+.-]*:\/\/[^:\/\s@]+:)[^@\s\/]+@/i' => '$1[redacted]@',
        ];
        foreach ($rules as $re => $by) {
            $text = (string) preg_replace($re, $by, $text);
        }
        return $text;
    }

    public static function show(mixed $v, int $limit = 200): string
    {
        $s = is_object($v) && !$v instanceof \JsonSerializable && !$v instanceof \stdClass ? get_class($v) . ' ' . json_encode(get_object_vars($v), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PARTIAL_OUTPUT_ON_ERROR)
            : (string) json_encode($v, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION | JSON_PARTIAL_OUTPUT_ON_ERROR);
        $s = self::redact($s);
        return strlen($s) > $limit ? substr($s, 0, $limit) . '... (' . strlen($s) . ' characters)' : $s;
    }

    private static function kind(mixed $v): string
    {
        return match (true) {
            $v === null => 'null', is_bool($v) => 'boolean', is_int($v) || is_float($v) => 'number', is_string($v) => 'string',
            is_array($v) => array_is_list($v) ? 'array' : 'object', is_object($v) => 'object', default => get_debug_type($v),
        };
    }

    /** @return list<array{path: string, kind: string, expected?: string, actual?: string}> */
    public static function values(mixed $expected, mixed $actual, int $limit = 50, int $maxDepth = 32): array
    {
        $out = [];
        $walk = function (mixed $e, mixed $a, string $path, int $depth, bool $sensitive) use (&$walk, &$out, $limit, $maxDepth): void {
            if (count($out) >= $limit || $e === $a) {
                return;
            }
            $val = fn (mixed $x) => $sensitive ? '[redacted]' : self::show($x);
            [$ke, $ka] = [self::kind($e), self::kind($a)];
            if ($ke !== $ka) {
                $out[] = ['path' => $path, 'kind' => 'type', 'expected' => $val($e) . " ({$ke})", 'actual' => $val($a) . " ({$ka})"];
                return;
            }
            if ($ke !== 'object' && $ke !== 'array') {
                $out[] = ['path' => $path, 'kind' => 'changed', 'expected' => $val($e), 'actual' => $val($a)];
                return;
            }
            if ($depth >= $maxDepth) {
                $out[] = ['path' => $path, 'kind' => 'changed', 'expected' => '[nested deeper than the comparison limit]', 'actual' => '[nested deeper than the comparison limit]'];
                return;
            }
            $ea = is_object($e) ? get_object_vars($e) : $e;
            $aa = is_object($a) ? get_object_vars($a) : $a;
            foreach (array_unique([...array_keys($ea), ...array_keys($aa)], SORT_REGULAR) as $k) {
                $p = is_int($k) ? "{$path}[{$k}]" : (preg_match('/^[A-Za-z_$][A-Za-z0-9_$]*$/', $k) ? "{$path}.{$k}" : $path . '[' . json_encode($k) . ']');
                $sens = $sensitive || (is_string($k) && preg_match(self::SENSITIVE_KEY, $k) === 1);
                $v2 = fn (mixed $x) => $sens ? '[redacted]' : self::show($x);
                if (!array_key_exists($k, $aa)) {
                    $out[] = ['path' => $p, 'kind' => 'missing', 'expected' => $v2($ea[$k])];
                } elseif (!array_key_exists($k, $ea)) {
                    $out[] = ['path' => $p, 'kind' => 'unexpected', 'actual' => $v2($aa[$k])];
                } else {
                    $walk($ea[$k], $aa[$k], $p, $depth + 1, $sens);
                }
            }
        };
        $walk($expected, $actual, '$', 0, false);
        return $out;
    }

    /** @param array<string, mixed> $payload */
    public static function encode(array $payload): string
    {
        $body = ['v' => 1] + array_filter($payload, fn ($v) => $v !== null);
        return self::MARKER . ' ' . rtrim(strtr(base64_encode((string) json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PARTIAL_OUTPUT_ON_ERROR)), '+/', '-_'), '=');
    }
}
