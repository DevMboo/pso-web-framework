<?php

namespace Tests\Feature;

use Tests\TestCase;

/** The service starts with its PSO configuration and answers through the PSO pipeline (kept by every template). */
class HealthTest extends TestCase
{
    public function testTheServiceIsAlive(): void
    {
        $this->get('/health/live')->assertOk();
    }

    public function testAnAnonymousRequestIsRefusedWithAProblem(): void
    {
        // every route requires a token unless it allows anonymous access: the refusal speaks the problem standard
        $r = $this->getJson('{{prefix}}/no-such-resource');
        $r->assertUnauthorized();
        $this->assertStringStartsWith('application/problem+json', (string) $r->headers->get('Content-Type'));
    }
}
