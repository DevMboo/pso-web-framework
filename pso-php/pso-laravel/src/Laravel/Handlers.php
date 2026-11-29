<?php

declare(strict_types=1);

namespace Pso\Laravel;

use Illuminate\Contracts\Container\Container;
use Pso\Dispatch\ConsumeContext;
use Pso\Dispatch\Dispatcher;

/**
 * The Dispatch consumers of the service, registered in a service provider's boot():
 *
 *     $this->app->make(Handlers::class)->on('orders.placed', ReserveStock::class);
 *
 * A handler is a class with handle(object $payload, ConsumeContext $ctx), resolved from the container for each message (constructor
 * injection works as in a controller). They run in `php artisan pso:work`, never in a web request.
 */
final class Handlers
{
    /** @var list<array{type: string, class: class-string, group: ?string, requireVerified: bool}> */
    private array $handlers = [];

    public function __construct(private readonly Container $app)
    {
    }

    /** @param class-string $class */
    public function on(string $type, string $class, ?string $group = null, bool $requireVerified = false): self
    {
        $this->handlers[] = ['type' => $type, 'class' => $class, 'group' => $group, 'requireVerified' => $requireVerified];
        return $this;
    }

    public function registerOn(Dispatcher $d): void
    {
        foreach ($this->handlers as $h) {
            $d->register($h['type'], fn (mixed $payload, ConsumeContext $ctx) => $this->app->make($h['class'])->handle($payload, $ctx), $h['group'], $h['requireVerified'], $h['class']);
        }
    }

    public function count(): int
    {
        return count($this->handlers);
    }
}
