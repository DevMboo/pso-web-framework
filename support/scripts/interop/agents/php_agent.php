<?php

// PSO Dispatch interoperability agent (PHP, pso/laravel without Laravel): the line protocol of support/scripts/interop/agents/python_agent.py.

declare(strict_types=1);

require getenv('CL_AUTOLOAD') ?: __DIR__ . '/../../../../dependency/php/pso-laravel/vendor/autoload.php';

use Pso\Dispatch\ConsumeContext;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\DispatchException;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\KafkaAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Dispatch\RabbitMqAdapter;
use Pso\Dispatch\RedisStreamsAdapter;
use Pso\Json\Canonical;
use Pso\Settings\PsoSettings;

$env = array_map('strval', getenv());
$env = array_merge($env, ['PSO_SERVICE_NAME' => $env['CL_SOURCE'], 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => $env['CL_PROVIDER'],
    'PSO_DISPATCH_TRUST_MODE' => $env['CL_TRUST_MODE'] ?? 'off', 'PSO_DISPATCH_REDIS_URL' => $env['PSO_TEST_REDIS_URL'] ?? '', 'PSO_DISPATCH_RABBITMQ_URL' => $env['PSO_TEST_RABBITMQ_URL'] ?? '',
    'PSO_DISPATCH_KAFKA_BROKERS' => $env['PSO_TEST_KAFKA_BROKERS'] ?? '', 'PSO_DISPATCH_IDEMPOTENCY_STORE' => 'memory', 'PSO_DISPATCH_RETRY_INITIAL_DELAY_MS' => '20']);
$s = PsoSettings::fromEnvironment($env);
$d = $s->dispatch;
$adapter = match ($d['provider']) {
    'redis' => new RedisStreamsAdapter($d['redisUrl'], 100000, 60000, 300),
    'rabbitmq' => new RabbitMqAdapter($d['rabbitmqUrl']),
    'kafka' => new KafkaAdapter($d['kafkaBrokers'], $s->service),
};
$dispatcher = new Dispatcher($s->service, $d, $adapter, EventRegistry::fromDirectory(getenv('CL_EVENTS_DIR') ?: __DIR__ . '/../dispatch'), new MemoryIdempotencyStore());

if ($env['CL_MODE'] === 'consume') {
    $on = function (mixed $payload, ConsumeContext $ctx): void {
        $e = $ctx->envelope;
        $out = ['type' => $e->type, 'id' => $e->id, 'source' => $e->source, 'correlationId' => $e->correlationId, 'version' => $e->version, 'verifiedSource' => $ctx->verifiedSource,
            'payload' => $payload, 'canonical' => Canonical::serialize($payload, true)];
        fwrite(STDOUT, 'RECEIVED ' . json_encode($out, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION) . "\n");
    };
    foreach (['it.user-created', 'it.order-placed'] as $ev) {
        $dispatcher->register($ev, $on, $env['CL_GROUP']);
    }
    stream_set_blocking(STDIN, false);
    $ready = false;
    $dispatcher->work(function () use (&$ready, $dispatcher): void {
        if (!$ready) {
            fwrite(STDOUT, "READY\n");
            $ready = true;
        }
        if (feof(STDIN)) {
            $dispatcher->stop(); // stdin closed: the harness is done
        }
    });
    $adapter->close();
} else {
    try {
        $r = $dispatcher->publish($env['CL_TYPE'], Canonical::parse($env['CL_PAYLOAD']), $env['CL_CORRELATION'], null, null, $env['CL_ID']);
        fwrite(STDOUT, "PUBLISHED {$r->provider}\n");
    } catch (DispatchException $e) {
        fwrite(STDOUT, "ERROR {$e->codeName} {$e->getMessage()}\n");
    }
    $adapter->close();
}
