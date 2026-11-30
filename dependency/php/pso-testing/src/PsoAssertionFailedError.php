<?php

declare(strict_types=1);

namespace Pso\Testing;

use PHPUnit\Framework\AssertionFailedError;

/** A PHPUnit assertion failure that also carries the PSO structured comparison (reported as a failure, never as an error). */
final class PsoAssertionFailedError extends AssertionFailedError
{
    /** @param list<array{path: string, kind: string, expected?: string, actual?: string}> $differences */
    public function __construct(string $message, mixed $expected = null, mixed $actual = null, public readonly array $differences = [], ?string $code = null, bool $withValues = true)
    {
        $lines = array_map(fn (array $d) => "  {$d['path']}: expected " . ($d['expected'] ?? '(absent)') . ', actual ' . ($d['actual'] ?? '(absent)'), array_slice($differences, 0, 8));
        if (!$differences && $withValues) {
            $lines = ['  Expected: ' . Diff::show($expected, 300), '  Actual:   ' . Diff::show($actual, 300)];
        }
        if (count($differences) > 8) {
            $lines[] = '  ... ' . (count($differences) - 8) . ' more';
        }
        $marker = Diff::encode(['message' => $message, 'expected' => $withValues ? Diff::show($expected, 2000) : null, 'actual' => $withValues ? Diff::show($actual, 2000) : null, 'differences' => $differences ?: null, 'code' => $code]);
        parent::__construct(implode("\n", [$message, ...$lines, $marker]));
    }
}
