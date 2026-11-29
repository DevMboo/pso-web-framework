<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Pso\Http\Correlation;

/**
 * Publishing to PSO Channels (browsers) through Dispatch, as the Spring starter does: the channel event is the payload of the declared
 * Dispatch event `channels.publish` (dispatch/channels.events.json, written by `pso channels:enable`), whose envelope carries this service's
 * name as `source`. The orchestrator checks that source against the channel's `publishers` list and delivers the event to the subscribed
 * browsers. Best effort: Dispatcher::publishChannel(); durable, with the data: Outbox::publishChannel() inside DB::transaction().
 */
final class ChannelMessage
{
    public const DISPATCH_EVENT = 'channels.publish';
    public const DEFAULT_MAX_PAYLOAD_BYTES = 32768;

    /**
     * The validated message {v, id, type, channel, ts, correlationId?, source, payload}.
     * @param array<string, mixed>|object $payload
     * @return array<string, mixed>
     */
    public static function build(string $source, string $channel, string $type, mixed $payload, ?string $id = null, ?string $correlationId = null, int $maxPayloadBytes = self::DEFAULT_MAX_PAYLOAD_BYTES): array
    {
        if (preg_match('/^[a-z][a-z0-9_-]{0,63}(\.[A-Za-z0-9_-]{1,64}){0,7}\z/', $channel) !== 1) {
            throw new ChannelPublishException('PSO_CHANNEL_INVALID_CHANNEL', 'the channel must be a concrete name such as candidate.c1 (lower-case first segment, then [A-Za-z0-9_-] segments): patterns and placeholders are not publishable');
        }
        if (strlen($type) > 100 || preg_match('/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)*\z/', $type) !== 1) {
            throw new ChannelPublishException('PSO_CHANNEL_INVALID_EVENT', 'the event type must be dotted lower-case, for example candidate.updated');
        }
        if ($id !== null && preg_match('/^[A-Za-z0-9_.:-]{8,100}\z/', $id) !== 1) {
            throw new ChannelPublishException('PSO_CHANNEL_INVALID_EVENT', 'the event id must be 8-100 characters of [A-Za-z0-9_.:-]');
        }
        if (is_array($payload) && $payload !== [] && array_is_list($payload)) {
            throw new ChannelPublishException('PSO_CHANNEL_INVALID_PAYLOAD', 'the payload must be a JSON object (an associative array or an object)');
        }
        if (!is_array($payload) && !is_object($payload)) {
            throw new ChannelPublishException('PSO_CHANNEL_INVALID_PAYLOAD', 'the payload must be a JSON object (an associative array or an object)');
        }
        $text = json_encode($payload === [] ? new \stdClass() : $payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        if ($text === false) {
            throw new ChannelPublishException('PSO_CHANNEL_INVALID_PAYLOAD', 'the payload cannot be serialized to JSON');
        }
        $body = json_decode($text);
        if (!$body instanceof \stdClass) {
            throw new ChannelPublishException('PSO_CHANNEL_INVALID_PAYLOAD', 'the payload must serialize to a JSON object');
        }
        if (strlen($text) > $maxPayloadBytes) {
            throw new ChannelPublishException('PSO_CHANNEL_PAYLOAD_TOO_LARGE', "the payload exceeds {$maxPayloadBytes} bytes");
        }
        $m = ['v' => 1, 'id' => $id ?? self::uuid(), 'type' => $type, 'channel' => $channel, 'ts' => gmdate('Y-m-d\TH:i:s') . sprintf('.%03dZ', (int) (microtime(true) * 1000) % 1000)];
        $cid = $correlationId ?? Correlation::current();
        if ($cid !== null && preg_match('/^[A-Za-z0-9._-]{8,64}\z/', $cid) === 1) {
            $m['correlationId'] = $cid;
        }
        $m['source'] = $source;
        $m['payload'] = $body;
        return $m;
    }

    private static function uuid(): string
    {
        $b = random_bytes(16);
        $b[6] = chr((ord($b[6]) & 0x0f) | 0x40);
        $b[8] = chr((ord($b[8]) & 0x3f) | 0x80);
        return vsprintf('%s%s-%s-%s-%s-%s%s%s', str_split(bin2hex($b), 4));
    }
}
