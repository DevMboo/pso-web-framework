<?php

// The database of this service comes from the PSO environment (PSO_DB_*; the password is a mounted secret read by PSO_SECRET_FILES).
// Each service owns its database: it is never shared with another service.
return [
    'default' => env('DB_CONNECTION', 'pgsql'),
    'connections' => [
        'pgsql' => [
            'driver' => 'pgsql',
            'host' => env('PSO_DB_HOST', '127.0.0.1'),
            'port' => env('PSO_DB_PORT', '5432'),
            'database' => env('PSO_DB_NAME', '{{dbname}}'),
            'username' => env('PSO_DB_USER', ''),
            'password' => \Pso\Settings\Secrets::value('PSO_DB_PASSWORD') ?? \Pso\Settings\Secrets::value('DB_PASSWORD', ''),
            'charset' => 'utf8',
            'prefix' => '',
            'search_path' => 'public',
            'sslmode' => env('PSO_DB_SSLMODE', 'prefer'),
            'timezone' => 'UTC',
        ],
        'sqlite' => [
            'driver' => 'sqlite',
            'database' => env('DB_DATABASE', ':memory:'),
            'foreign_key_constraints' => true,
        ],
    ],
    'migrations' => ['table' => 'migrations', 'update_date_on_publish' => true],
];
