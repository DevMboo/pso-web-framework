<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Pso\Json\Canonical;
use stdClass;

/** The closed JSON Schema subset of PSO Dispatch, identical in every runtime (string lengths in UTF-16 code units). */
final class Schema
{
    private const KEYWORDS = ['type', 'properties', 'required', 'additionalProperties', 'enum', 'items', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern', 'description', 'title'];
    private const TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];

    /** An ECMAScript pattern as PCRE: UTF-8 mode, "$" at the very end only (D), the delimiter escaped. */
    public static function pcre(string $pattern): string
    {
        return '/' . str_replace('/', '\\/', $pattern) . '/uD';
    }

    /** @return list<string> */
    public static function schemaProblems(mixed $s, string $path = '$'): array
    {
        if (!$s instanceof stdClass) {
            return ["{$path}: a schema must be an object"];
        }
        $p = [];
        foreach (array_keys(get_object_vars($s)) as $k) {
            if (!in_array((string) $k, self::KEYWORDS, true)) {
                $p[] = "{$path}: unsupported keyword \"{$k}\"";
            }
        }
        $t = $s->type ?? null;
        foreach ($t === null ? [] : (is_array($t) ? $t : [$t]) as $x) {
            if (!is_string($x) || !in_array($x, self::TYPES, true)) {
                $p[] = "{$path}: unknown type " . Canonical::serialize($x);
            }
        }
        if (property_exists($s, 'properties')) {
            if (!$s->properties instanceof stdClass) {
                $p[] = "{$path}.properties must be an object";
            } else {
                foreach (get_object_vars($s->properties) as $k => $v) {
                    array_push($p, ...self::schemaProblems($v, "{$path}.{$k}"));
                }
            }
        }
        if (property_exists($s, 'items')) {
            array_push($p, ...self::schemaProblems($s->items, "{$path}[]"));
        }
        if (property_exists($s, 'required') && (!is_array($s->required) || array_filter($s->required, fn ($x) => !is_string($x)))) {
            $p[] = "{$path}.required must be a list of names";
        }
        if (property_exists($s, 'pattern') && (!is_string($s->pattern) || @preg_match(self::pcre($s->pattern), '') === false)) {
            $p[] = "{$path}.pattern is not a valid expression";
        }
        return $p;
    }

    public static function typeOf(mixed $v): string
    {
        return match (true) {
            $v === null => 'null',
            is_bool($v) => 'boolean',
            is_array($v) => 'array',
            $v instanceof stdClass => 'object',
            Envelope::isInteger($v) => 'integer',
            is_float($v) => 'number',
            is_string($v) => 'string',
            default => get_debug_type($v),
        };
    }

    /** @return list<string> the problems of a value (paths never include the offending values) */
    public static function validate(stdClass $s, mixed $value, string $path = '$'): array
    {
        $p = [];
        if (property_exists($s, 'type')) {
            $ts = is_array($s->type) ? $s->type : [$s->type];
            $actual = self::typeOf($value);
            $ok = false;
            foreach ($ts as $t) {
                if ($t === $actual || ($t === 'number' && $actual === 'integer')) {
                    $ok = true;
                }
            }
            if (!$ok) {
                return ["{$path}: expected " . implode('|', $ts) . ", got {$actual}"];
            }
        }
        if (property_exists($s, 'enum')) {
            $c = Canonical::serialize($value);
            $found = false;
            foreach ($s->enum as $x) {
                if (Canonical::serialize($x) === $c) {
                    $found = true;
                }
            }
            if (!$found) {
                $p[] = "{$path}: not one of the allowed values";
            }
        }
        if (is_string($value)) {
            $n = Canonical::utf16Length($value);
            if (isset($s->minLength) && $n < $s->minLength) {
                $p[] = "{$path}: shorter than " . Canonical::formatNumber($s->minLength);
            }
            if (isset($s->maxLength) && $n > $s->maxLength) {
                $p[] = "{$path}: longer than " . Canonical::formatNumber($s->maxLength);
            }
            if (isset($s->pattern) && preg_match(self::pcre($s->pattern), $value) !== 1) {
                $p[] = "{$path}: does not match the required pattern";
            }
        }
        if ((is_int($value) || is_float($value))) {
            if (isset($s->minimum) && $value < $s->minimum) {
                $p[] = "{$path}: below " . Canonical::formatNumber($s->minimum);
            }
            if (isset($s->maximum) && $value > $s->maximum) {
                $p[] = "{$path}: above " . Canonical::formatNumber($s->maximum);
            }
        }
        if (is_array($value)) {
            if (isset($s->minItems) && count($value) < $s->minItems) {
                $p[] = "{$path}: fewer than " . Canonical::formatNumber($s->minItems) . ' items';
            }
            if (isset($s->maxItems) && count($value) > $s->maxItems) {
                $p[] = "{$path}: more than " . Canonical::formatNumber($s->maxItems) . ' items';
            }
            if (isset($s->items) && $s->items instanceof stdClass) {
                foreach ($value as $i => $x) {
                    array_push($p, ...self::validate($s->items, $x, "{$path}[{$i}]"));
                }
            }
        }
        if ($value instanceof stdClass) {
            $o = get_object_vars($value);
            foreach ($s->required ?? [] as $r) {
                if (!array_key_exists($r, $o)) {
                    $p[] = "{$path}.{$r}: is required";
                }
            }
            $props = isset($s->properties) && $s->properties instanceof stdClass ? get_object_vars($s->properties) : [];
            foreach ($o as $k => $v) {
                if (isset($props[$k]) && $props[$k] instanceof stdClass) {
                    array_push($p, ...self::validate($props[$k], $v, "{$path}.{$k}"));
                } elseif (($s->additionalProperties ?? true) === false) {
                    $p[] = "{$path}.{$k}: is not allowed";
                }
            }
        }
        return $p;
    }
}
