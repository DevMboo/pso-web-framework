<?php

declare(strict_types=1);

namespace Pso\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Pso\Dispatch\ChannelMessage;
use Pso\Dispatch\ChannelPublishException;
use Pso\Dispatch\Dispatcher;
use Pso\Dispatch\EventRegistry;
use Pso\Dispatch\MemoryAdapter;
use Pso\Dispatch\MemoryIdempotencyStore;
use Pso\Settings\PsoSettings;

/** Publishing to PSO Channels from Laravel: the same message, Dispatch event and refusals as the Spring starter. */
final class ChannelsTest extends TestCase
{
    public function testAChannelEventTravelsAsTheDeclaredDispatchEventWithThisServiceAsSource(): void
    {
        $dir = sys_get_temp_dir() . '/pso-channels-' . bin2hex(random_bytes(4));
        mkdir($dir);
        // the declaration `pso channels:enable` writes (dispatch/channels.events.json)
        file_put_contents("{$dir}/channels.events.json", json_encode(['events' => [[
            'name' => 'channels.publish', 'version' => 1, 'channel' => 'channels-events', 'key' => 'channel', 'compatibility' => 'full',
            'schema' => ['type' => 'object', 'required' => ['v', 'id', 'type', 'channel', 'ts', 'source', 'payload'], 'additionalProperties' => false, 'properties' => [
                'v' => ['type' => 'integer'], 'id' => ['type' => 'string'], 'type' => ['type' => 'string'], 'channel' => ['type' => 'string'], 'ts' => ['type' => 'string'],
                'correlationId' => ['type' => 'string'], 'source' => ['type' => 'string'], 'payload' => ['type' => 'object']]],
        ]]]));
        $s = PsoSettings::fromEnvironment(['PSO_SERVICE_NAME' => 'inventory', 'PSO_DISPATCH_ENABLED' => 'true', 'PSO_DISPATCH_PROVIDER' => 'redis', 'PSO_DISPATCH_REDIS_URL' => 'redis://unused:6379']);
        $a = new MemoryAdapter();
        $d = new Dispatcher($s->service, $s->dispatch, $a, EventRegistry::fromDirectory($dir), new MemoryIdempotencyStore(), null, fn (int $ms) => null);
        $id = $d->publishChannel('products', 'billing.product-created', ['productId' => 'p-1', 'sku' => 'SKU-1']);
        ['channel' => $channel, 'body' => $body] = $a->published[0];
        self::assertSame('channels-events', $channel);
        $env = json_decode($body, true);
        self::assertSame('channels.publish', $env['type']);
        self::assertSame('inventory', $env['source']);
        self::assertSame($id, $env['payload']['id']);
        self::assertSame('products', $env['payload']['channel']);
        self::assertSame('billing.product-created', $env['payload']['type']);
        self::assertSame('inventory', $env['payload']['source']);
        self::assertSame(['productId' => 'p-1', 'sku' => 'SKU-1'], $env['payload']['payload']);
    }

    /** @return array<string, array{string, string, string}> */
    public static function invalid(): array
    {
        return [
            'pattern' => ['candidate.{id}', 'candidate.updated', 'PSO_CHANNEL_INVALID_CHANNEL'],
            'upper case' => ['Products', 'candidate.updated', 'PSO_CHANNEL_INVALID_CHANNEL'],
            'trailing newline' => ["products\n", 'candidate.updated', 'PSO_CHANNEL_INVALID_CHANNEL'],
            'event type' => ['products', 'Product Created', 'PSO_CHANNEL_INVALID_EVENT'],
        ];
    }

    /** @dataProvider invalid */
    #[\PHPUnit\Framework\Attributes\DataProvider('invalid')]
    public function testInvalidChannelsAndEventTypesAreRefused(string $channel, string $type, string $code): void
    {
        try {
            ChannelMessage::build('billing', $channel, $type, ['a' => 1]);
            self::fail('accepted');
        } catch (ChannelPublishException $e) {
            self::assertSame($code, $e->codeName);
        }
    }

    public function testThePayloadMustBeAnObjectWithinTheSizeLimit(): void
    {
        foreach ([[[1, 2], 'PSO_CHANNEL_INVALID_PAYLOAD'], [['s' => str_repeat('x', 40000)], 'PSO_CHANNEL_PAYLOAD_TOO_LARGE']] as [$payload, $code]) {
            try {
                ChannelMessage::build('billing', 'products', 'a.b', $payload);
                self::fail('accepted');
            } catch (ChannelPublishException $e) {
                self::assertSame($code, $e->codeName);
            }
        }
        self::assertSame('evt-12345678', ChannelMessage::build('billing', 'products.p1', 'a.b', ['x' => 1], 'evt-12345678')['id']);
        self::assertSame('{}', json_encode(ChannelMessage::build('billing', 'products', 'a.b', [])['payload']));
    }
}
