<?php

declare(strict_types=1);

namespace Pso\Settings;

/**
 * A secret for a Laravel configuration file (they are read before any service provider runs): the variable when it is set, otherwise the
 * file /run/secrets/<NAME> when PSO_SECRET_FILES names it (how the PSO infrastructure mounts secrets: never as a value in the compose file,
 * the image or the environment).
 */
final class Secrets
{
    public static function value(string $name, ?string $default = null): ?string
    {
        $v = getenv($name);
        if (is_string($v) && $v !== '') {
            return $v;
        }
        $listed = array_map('trim', explode(',', (string) getenv('PSO_SECRET_FILES')));
        if (in_array($name, $listed, true) && preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/D', $name) === 1) {
            $f = @file_get_contents("/run/secrets/{$name}");
            if ($f !== false) {
                return trim($f);
            }
        }
        return $default;
    }
}
