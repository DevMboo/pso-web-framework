<?php

namespace App\Providers;

use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    public function register(): void
    {
    }

    /** PSO Dispatch consumers are registered here: $this->app->make(\Pso\Laravel\Handlers::class)->on('orders.placed', ReserveStock::class); */
    public function boot(): void
    {
    }
}
