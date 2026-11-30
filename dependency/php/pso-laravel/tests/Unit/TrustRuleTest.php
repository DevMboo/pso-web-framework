<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Pso\Settings\PsoSettings;

/** Production refuses an unauthenticated Dispatch, as the Node and Spring runtimes do. */
final class TrustRuleTest extends TestCase
{
    private const RULE = 'production requires publisher authentication';

    /** @param array<string, string> $extra */
    private static function problems(array $extra): string
    {
        try {
            PsoSettings::fromEnvironment($extra + ['PSO_SERVICE_NAME' => 'inventory', 'PSO_ENV' => 'production', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'redis', 'PSO_DISPATCH_REDIS_URL' => 'redis://redis:6379']);
            return '';
        } catch (\Throwable $e) {
            return $e->getMessage();
        }
    }

    public function testModeOffIsRefusedInProductionUnlessDeclared(): void
    {
        self::assertStringContainsString(self::RULE, self::problems([]));
        self::assertStringNotContainsString(self::RULE, self::problems(['PSO_DISPATCH_ALLOW_UNAUTHENTICATED' => 'true']));
        self::assertStringNotContainsString(self::RULE, self::problems(['PSO_DISPATCH_TRUST_MODE' => 'required', 'PSO_DISPATCH_SIGNING_KEY' => str_repeat('k', 40)]));
        self::assertStringNotContainsString(self::RULE, self::problems(['PSO_ENV' => 'development']));
    }
}
