<?php

return [
    'name' => '{{name}}',
    'env' => env('PSO_ENV', 'development') === 'production' ? 'production' : 'local',
    // never true in production: errors are RFC 9457 problems without internal details either way
    'debug' => env('PSO_ENV', 'development') !== 'production' && (bool) env('APP_DEBUG', false),
    'url' => env('APP_URL', 'http://localhost'),
    'timezone' => 'UTC',
    'locale' => 'en',
    'fallback_locale' => 'en',
    'cipher' => 'AES-256-CBC',
    'key' => env('APP_KEY'),
    'maintenance' => ['driver' => 'file'],
];
