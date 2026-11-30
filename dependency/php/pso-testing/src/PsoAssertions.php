<?php

declare(strict_types=1);

namespace Pso\Testing;

/**
 * PSO assertions for PHPUnit test cases (`use PsoAssertions;`). They complement PHPUnit's own assertions, which stay available: each
 * failure is a PHPUnit failure that also carries the differing paths with typed expected and actual values. Argument order follows
 * PHPUnit: expected first, actual second.
 */
trait PsoAssertions
{
    /** Deep, strict structural equality; the failure lists every differing path ($.status, $.items[2].price, ...). */
    public function assertStructure(mixed $expected, mixed $actual, string $message = 'the value is not the expected one'): void
    {
        $d = Diff::values($expected, $actual);
        $this->addToAssertionCount(1);
        if ($d) {
            throw new PsoAssertionFailedError($message, $expected, $actual, $d);
        }
    }

    /** `$actual` has at least the keys of `$expected` with equal values (nested arrays compared the same way). */
    public function assertMatchesShape(array $expected, mixed $actual, string $message = 'the value does not match the expected shape'): void
    {
        $subset = function (mixed $e, mixed $a) use (&$subset): mixed {
            if (!is_array($e) || array_is_list($e) || !is_array($a)) {
                return $a;
            }
            $out = [];
            foreach ($e as $k => $v) {
                if (array_key_exists($k, $a)) {
                    $out[$k] = $subset($v, $a[$k]);
                }
            }
            return $out;
        };
        $a = is_object($actual) ? json_decode((string) json_encode($actual), true) : $actual;
        $this->assertStructure($expected, $subset($expected, $a), $message);
    }

    /**
     * An RFC 9457 problem as every PSO runtime writes it: the status, application/problem+json, type, title and a matching status member,
     * plus the PSO code when given. Works with Laravel's TestResponse. Returns the problem document.
     *
     * @return array<string, mixed>
     */
    public function assertProblem(object $response, int $status, ?string $code = null, ?string $title = null): array
    {
        $got = $response->getStatusCode();
        $body = json_decode((string) $response->getContent(), true);
        $this->addToAssertionCount(1);
        if ($got !== $status) {
            throw new PsoAssertionFailedError("HTTP status {$got}, expected {$status}", $status, $got, [['path' => 'status', 'kind' => 'changed', 'expected' => (string) $status, 'actual' => (string) $got], ...(is_array($body) && isset($body['code']) ? [['path' => '$.code', 'kind' => 'changed', 'actual' => json_encode($body['code'])]] : [])]);
        }
        $ct = (string) $response->headers->get('Content-Type');
        if (!str_starts_with(strtolower($ct), 'application/problem+json')) {
            throw new PsoAssertionFailedError("content type is " . ($ct ?: '(missing)'), 'application/problem+json', $ct ?: '(missing)');
        }
        $d = [];
        if (!is_array($body) || !is_string($body['type'] ?? null)) { $d[] = ['path' => '$.type', 'kind' => 'missing', 'expected' => 'a type URI']; }
        if (!is_string($body['title'] ?? null)) { $d[] = ['path' => '$.title', 'kind' => 'missing', 'expected' => 'a title']; }
        if (($body['status'] ?? null) !== $status) { $d[] = ['path' => '$.status', 'kind' => 'changed', 'expected' => (string) $status, 'actual' => json_encode($body['status'] ?? null)]; }
        if ($code !== null && ($body['code'] ?? null) !== $code) { $d[] = ['path' => '$.code', 'kind' => 'changed', 'expected' => json_encode($code), 'actual' => json_encode($body['code'] ?? null)]; }
        if ($title !== null && ($body['title'] ?? null) !== $title) { $d[] = ['path' => '$.title', 'kind' => 'changed', 'expected' => json_encode($title), 'actual' => json_encode($body['title'] ?? null)]; }
        if ($d) {
            throw new PsoAssertionFailedError('the response is not the expected RFC 9457 problem', ['status' => $status, 'code' => $code], $body, $d);
        }
        return $body;
    }

    /** Marks a generated or unfinished test INCOMPLETE: pso test reports it as incomplete, never as passed. */
    public function pending(string $reason = 'the test scenario is not written yet'): never
    {
        $this->markTestIncomplete("incomplete: {$reason}");
    }
}
