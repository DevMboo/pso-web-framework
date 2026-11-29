<?php

declare(strict_types=1);

namespace Pso\Problems;

/**
 * Throw it anywhere in application code: the PSO exception rendering answers with the problem of $kind. The detail is shown to the caller,
 * so it must not contain internal information.
 */
class ProblemException extends \RuntimeException
{
    /** @param list<array{message: string, field?: string|null}> $errors */
    public function __construct(public readonly string $kind, public readonly ?string $detail = null, public readonly array $errors = [])
    {
        parent::__construct($detail ?? $kind);
    }

    public static function notFound(string $detail): self
    {
        return new self('not_found', $detail);
    }

    public static function conflict(string $detail): self
    {
        return new self('conflict', $detail);
    }

    public function status(): int
    {
        return ProblemCatalog::statusOf($this->kind);
    }
}
