<?php

declare(strict_types=1);

namespace Pso\Json;

use JsonException;
use stdClass;

/**
 * Canonical JSON: the exact bytes the TypeScript, Java, C# and Python runtimes produce for the same value (ECMAScript JSON.stringify rules).
 *
 * Values are the decoded form of json_decode(..., false): objects are stdClass (so {} and [] stay distinct), lists are arrays. Strings escape
 * only ", \ and control characters; numbers are IEEE 754 doubles written like Number.prototype.toString; object keys can be sorted by UTF-16
 * code units. Exact money values travel as strings ("12.50") or integer minor units: a JSON number is a double in every runtime.
 */
final class Canonical
{
    public static function serialize(mixed $v, bool $sortKeys = false): string
    {
        $out = '';
        self::write($v, $sortKeys, $out);
        return $out;
    }

    /** Untrusted bytes to plain data (objects as stdClass, "__proto__" members dropped like the TypeScript parser does). */
    public static function parse(string $raw): mixed
    {
        try {
            $v = json_decode($raw, false, 512, JSON_THROW_ON_ERROR);
        } catch (JsonException $e) {
            throw new \InvalidArgumentException('not valid JSON', 0, $e);
        }
        return self::strip($v);
    }

    /** Converts associative arrays (what application code builds) into the object form; lists stay lists. */
    public static function fromPhp(mixed $v): mixed
    {
        if ($v instanceof \JsonSerializable) {
            $v = $v->jsonSerialize();
        }
        if ($v instanceof stdClass) {
            $o = new stdClass();
            foreach (get_object_vars($v) as $k => $x) {
                $o->{$k} = self::fromPhp($x);
            }
            return $o;
        }
        if (is_array($v)) {
            if (array_is_list($v)) {
                return array_map([self::class, 'fromPhp'], $v);
            }
            $o = new stdClass();
            foreach ($v as $k => $x) {
                $o->{(string) $k} = self::fromPhp($x);
            }
            return $o;
        }
        if (is_object($v)) {
            throw new \InvalidArgumentException(get_class($v) . ' is not JSON data (convert UUIDs, dates and decimals to strings first)');
        }
        return $v;
    }

    /** String.prototype.length: UTF-16 code units, like every other runtime. */
    public static function utf16Length(string $s): int
    {
        return intdiv(strlen(mb_convert_encoding($s, 'UTF-16LE', 'UTF-8')), 2);
    }

    public static function formatNumber(int|float $v): string
    {
        if (is_int($v) && abs($v) <= 9007199254740992) {
            return (string) $v;
        }
        $f = (float) $v;
        if (is_nan($f) || is_infinite($f)) {
            throw new \InvalidArgumentException('NaN and infinite numbers cannot be represented in JSON');
        }
        if ($f == 0.0) {
            return '0';
        }
        // var_export / serialize_precision=-1 give the shortest digits that round-trip, which ECMAScript uses too
        $r = strtoupper(var_export(abs($f), true));
        $parts = explode('E', $r);
        $mant = $parts[0];
        $exp = isset($parts[1]) ? (int) $parts[1] : 0;
        $dot = strpos($mant, '.');
        $fracLen = $dot === false ? 0 : strlen($mant) - $dot - 1;
        $all = ltrim(str_replace('.', '', $mant), '0');
        $digits = rtrim($all, '0');
        $exponent = $exp - $fracLen + (strlen($all) - strlen($digits));
        $k = strlen($digits);
        $n = $k + $exponent;
        if ($k <= $n && $n <= 21) {
            $s = $digits . str_repeat('0', $n - $k);
        } elseif (0 < $n && $n <= 21) {
            $s = substr($digits, 0, $n) . '.' . substr($digits, $n);
        } elseif (-6 < $n && $n <= 0) {
            $s = '0.' . str_repeat('0', -$n) . $digits;
        } else {
            $e = $n - 1;
            $s = $digits[0] . ($k > 1 ? '.' . substr($digits, 1) : '') . 'e' . ($e >= 0 ? '+' : '-') . abs($e);
        }
        return ($f < 0 ? '-' : '') . $s;
    }

    private static function strip(mixed $v): mixed
    {
        if ($v instanceof stdClass) {
            unset($v->{'__proto__'});
            foreach (get_object_vars($v) as $k => $x) {
                $v->{$k} = self::strip($x);
            }
        } elseif (is_array($v)) {
            foreach ($v as $i => $x) {
                $v[$i] = self::strip($x);
            }
        }
        return $v;
    }

    private static function writeString(string $s, string &$out): void
    {
        $out .= '"';
        $len = strlen($s);
        for ($i = 0; $i < $len; $i++) {
            $c = $s[$i];
            $o = ord($c);
            if ($c === '"') {
                $out .= '\\"';
            } elseif ($c === '\\') {
                $out .= '\\\\';
            } elseif ($o < 0x20) {
                $out .= match ($o) { 8 => '\\b', 12 => '\\f', 10 => '\\n', 13 => '\\r', 9 => '\\t', default => sprintf('\\u%04x', $o) };
            } else {
                $out .= $c; // UTF-8 bytes are written as they are
            }
        }
        $out .= '"';
    }

    /** @return list<int> UTF-16 code units of a key (Array.prototype.sort order) */
    private static function units(string $s): array
    {
        $b = mb_convert_encoding($s, 'UTF-16BE', 'UTF-8');
        return array_values(unpack('n*', $b) ?: []);
    }

    /** Lexicographic order of UTF-16 code units (PHP's <=> on arrays compares their length first, which is not string order). */
    public static function compareUtf16(string $a, string $b): int
    {
        $x = self::units($a);
        $y = self::units($b);
        $n = min(count($x), count($y));
        for ($i = 0; $i < $n; $i++) {
            if ($x[$i] !== $y[$i]) {
                return $x[$i] <=> $y[$i];
            }
        }
        return count($x) <=> count($y);
    }

    private static function write(mixed $v, bool $sort, string &$out): void
    {
        if ($v === null) {
            $out .= 'null';
        } elseif ($v === true) {
            $out .= 'true';
        } elseif ($v === false) {
            $out .= 'false';
        } elseif (is_string($v)) {
            self::writeString($v, $out);
        } elseif (is_int($v) || is_float($v)) {
            $out .= self::formatNumber($v);
        } elseif ($v instanceof stdClass || (is_array($v) && !array_is_list($v))) {
            $items = $v instanceof stdClass ? get_object_vars($v) : $v;
            $keys = array_map('strval', array_keys($items));
            if ($sort) {
                usort($keys, [self::class, 'compareUtf16']);
            }
            $out .= '{';
            $first = true;
            foreach ($keys as $k) {
                if (!$first) {
                    $out .= ',';
                }
                $first = false;
                self::writeString($k, $out);
                $out .= ':';
                self::write($items[$k], $sort, $out);
            }
            $out .= '}';
        } elseif (is_array($v)) {
            $out .= '[';
            foreach ($v as $i => $x) {
                if ($i > 0) {
                    $out .= ',';
                }
                self::write($x, $sort, $out);
            }
            $out .= ']';
        } else {
            throw new \InvalidArgumentException(get_debug_type($v) . ' is not JSON data');
        }
    }
}
