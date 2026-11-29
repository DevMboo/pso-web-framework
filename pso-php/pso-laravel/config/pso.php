<?php

return [
    // the cache store of the rate-limit buckets and the request metrics: shared by every PHP worker (redis or database in production)
    'rate_limit_store' => env('PSO_RATE_LIMIT_STORE'),
    'metrics_store' => env('PSO_METRICS_STORE'),
];
