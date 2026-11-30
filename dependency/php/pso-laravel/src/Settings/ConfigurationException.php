<?php

declare(strict_types=1);

namespace Pso\Settings;

/** The PSO configuration of the service is invalid: raised when the application boots, every problem listed together. */
final class ConfigurationException extends \RuntimeException
{
    /** @param list<string> $problems */
    public function __construct(public readonly array $problems, public readonly string $codeName = 'PSO_CONFIG_INVALID')
    {
        parent::__construct("invalid PSO configuration:\n - " . implode("\n - ", $problems));
    }
}
