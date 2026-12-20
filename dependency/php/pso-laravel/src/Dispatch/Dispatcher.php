<?php

declare(strict_types=1);

namespace Pso\Dispatch;

use Psr\Log\LoggerInterface;
use Pso\Http\Correlation;
use Pso\Observability\Tracing;
use Pso\Json\Canonical;

/**
 * The provider-independent Dispatch runtime for PHP, with the semantics of every other runtime: schema-validated publishing with signatures;
 * on consumption envelope / version / schema checks, publisher verification, an atomic claim on <group>:<event id>, retries with exponential
 * back-off and finally <channel>.dlq with the x-pso-* headers. Delivery is at least once. Consumers run in the `pso:work` process.
 */
final class Dispatcher
{
    /** @var list<array{type: string, group: string, invoke: callable, requireVerified: bool, name: string}> */
    private array $handlers = [];
    /** @var array<string, int> */
    public array $metrics = ['published' => 0, 'publishFailed' => 0, 'consumed' => 0, 'failed' => 0, 'retried' => 0, 'deadLettered' => 0, 'dropped' => 0, 'duplicates' => 0, 'poison' => 0, 'untrusted' => 0, 'unverified' => 0, 'contended' => 0, 'leaseLost' => 0];
    private bool $stopping = false;
    private ?RetryPolicy $retryPolicy = null;
    /** @var callable(int): void */
    private $sleepMs;

    /** @param array<string, mixed> $settings the dispatch block of PsoSettings */
    public function __construct(
        public readonly string $source,
        private readonly array $settings,
        public readonly Adapter $adapter,
        public readonly EventRegistry $registry,
        private readonly IdempotencyStore $idempotency,
        private readonly ?LoggerInterface $log = null,
        ?callable $sleepMs = null,
    ) {
        $this->sleepMs = $sleepMs ?? fn (int $ms) => usleep($ms * 1000);
    }

    /** A consumer: $invoke(payload, ConsumeContext). Registered before work(). */
    public function register(string $type, callable $invoke, ?string $group = null, bool $requireVerified = false, ?string $name = null): void
    {
        if ($this->registry->get($type) === null) {
            throw new DispatchException('PSO_DISPATCH_CONSUMER', "\"{$type}\" is not a declared event (dispatch/*.events.json)");
        }
        $this->handlers[] = ['type' => $type, 'group' => $group ?? $this->source, 'invoke' => $invoke, 'requireVerified' => $requireVerified, 'name' => $name ?? $type];
    }

    /** @return list<array{type: string, group: string, name: string}> */
    public function consumers(): array
    {
        return array_map(fn ($h) => ['type' => $h['type'], 'group' => $h['group'], 'name' => $h['name']], $this->handlers);
    }

    /** Validates and builds the canonical message without sending it (what the transactional outbox stores). */
    public function prepare(string $type, mixed $payload, ?string $correlationId = null, ?string $causationId = null, ?string $key = null, ?string $id = null): PreparedEvent
    {
        $decl = $this->registry->get($type) ?? throw new DispatchException('PSO_DISPATCH_UNKNOWN_EVENT', "event \"{$type}\" is not declared in dispatch/*.events.json: declare it before publishing");
        if (!$decl->publish) {
            throw new DispatchException('PSO_DISPATCH_NOT_PUBLISHER', "event \"{$type}\" is declared as consume-only in this service");
        }
        $node = Canonical::fromPhp($payload);
        if ($decl->schema !== null && ($bad = Schema::validate($decl->schema, $node))) {
            throw new DispatchException('PSO_DISPATCH_SCHEMA', "payload of \"{$type}\" violates its schema: " . implode('; ', array_slice($bad, 0, 5)));
        }
        $env = Envelope::create($type, $decl->version, $this->source, $node, $correlationId ?? Correlation::current(), $causationId, Correlation::traceparent(), $id);
        $body = $env->serialize();
        if (strlen($body) > $this->settings['maxMessageBytes']) {
            throw new DispatchException('PSO_DISPATCH_ENVELOPE_TOO_LARGE', "event \"{$type}\" exceeds {$this->settings['maxMessageBytes']} bytes");
        }
        return new PreparedEvent($env, $decl->channel, $key ?? $decl->keyOf($node), $body);
    }

    /** @return array<string, string> */
    public function signatureHeaders(string $channel, string $body): array
    {
        $t = $this->settings['trust'];
        return $t->signingKey !== null ? [Trust::HEADER => Trust::sign($t->signingKey, $channel, $body)] : [];
    }

    /**
     * Best effort: a PSO Channels event sent now through Dispatch (lost if the broker is down). Prefer Outbox::publishChannel() for data changes.
     * @param array<string, mixed>|object $payload
     * @return string the channel event id
     */
    public function publishChannel(string $channel, string $type, mixed $payload, ?string $id = null): string
    {
        $m = ChannelMessage::build($this->source, $channel, $type, $payload, $id);
        try {
            $this->publish(ChannelMessage::DISPATCH_EVENT, $m, null, null, $channel);
        } catch (DispatchException $e) {
            throw new ChannelPublishException('PSO_CHANNEL_TRANSPORT', "Dispatch refused the channel event ({$e->codeName}): is \"" . ChannelMessage::DISPATCH_EVENT . "\" declared (dispatch/channels.events.json, `pso channels:enable`) and the provider enabled?", $e);
        }
        return $m['id'];
    }

    public function publish(string $type, mixed $payload, ?string $correlationId = null, ?string $causationId = null, ?string $key = null, ?string $id = null): PublishResult
    {
        // the producer span: the envelope's trace (prepare() reads the current traceparent) is this span, consumers continue it
        $span = Tracing::producer($type, $this->registry->get($type)?->channel ?? 'unknown');
        $prev = Correlation::swapTraceparent($span->traceparent());
        try {
            $r = $this->publishNow($type, $payload, $correlationId, $causationId, $key, $id);
            $span->end();
            return $r;
        } catch (\Throwable $e) {
            $span->end(null, null, true);
            throw $e;
        } finally {
            Correlation::swapTraceparent($prev);
        }
    }

    private function publishNow(string $type, mixed $payload, ?string $correlationId, ?string $causationId, ?string $key, ?string $id): PublishResult
    {
        $p = $this->prepare($type, $payload, $correlationId, $causationId, $key, $id);
        try {
            $r = $this->adapter->publishRaw($p->channel, $p->body, $p->key, $this->signatureHeaders($p->channel, $p->body), $p->envelope->id, $type);
        } catch (DispatchException $e) {
            $this->metrics['publishFailed']++;
            throw $e;
        } catch (\Throwable $e) {
            $this->metrics['publishFailed']++;
            throw new DispatchException('PSO_DISPATCH_PUBLISH_FAILED', "publishing \"{$type}\" failed (" . (new \ReflectionClass($e))->getShortName() . ')', $e);
        }
        $this->metrics['published']++;
        return $r;
    }

    /** retryMode / retryDelays beside the back-off settings; an invalid one throws PSO_DISPATCH_RETRY. */
    public function retryPolicy(): RetryPolicy
    {
        return $this->retryPolicy ??= RetryPolicy::fromSettings($this->settings);
    }

    public function stop(): void
    {
        $this->stopping = true;
        $this->adapter->stop();
    }

    public function stopping(): bool
    {
        return $this->stopping;
    }

    /** Consumes until stop() (the worker loop); $tick runs between polls (the outbox relay, signal dispatch). */
    public function work(?callable $tick = null): void
    {
        $groups = [];
        foreach ($this->handlers as $h) {
            $channel = $this->registry->get($h['type'])->channel;
            $groups["{$channel}\0{$h['group']}"][] = $h;
        }
        $retry = $this->retryPolicy();
        if ($groups && $retry->delayed() && !$this->adapter instanceof DelayedRetry) {
            throw new DispatchException('PSO_DISPATCH_RETRY_MODE', "the {$this->adapter->provider()} transport cannot schedule delayed retries: use retry mode \"inline\"");
        }
        $tiers = $retry->delayed() ? $retry->tiers() : [];
        $subs = [];
        foreach ($groups as $k => $hs) {
            [$channel, $group] = explode("\0", $k);
            $subs[] = new Subscription($channel, $group, fn (Delivery $d) => $this->process($d, $group, $hs), $tiers);
        }
        $this->adapter->consume($subs, function () use ($tick): bool {
            if ($tick !== null) {
                $tick();
            }
            return !$this->stopping;
        });
    }

    /** @param list<array{type: string, group: string, invoke: callable, requireVerified: bool, name: string}> $handlers */
    public function process(Delivery $d, string $group, array $handlers): void
    {
        try {
            $env = Envelope::parse($d->body, $this->settings['maxMessageBytes']);
        } catch (DispatchException $e) {
            $this->metrics['poison']++;
            $this->deadLetter($d, $group, 0, $e->codeName);
            return;
        }
        $mine = array_values(array_filter($handlers, fn ($h) => $h['type'] === $env->type));
        if (!$mine) {
            ($d->ack)();
            return;
        }
        $decl = $this->registry->get($env->type);
        if ($env->version !== $decl->version && !in_array($env->version, $decl->accepts, true)) {
            $this->metrics['poison']++;
            $this->deadLetter($d, $group, 0, 'PSO_DISPATCH_UNSUPPORTED_VERSION');
            return;
        }
        if ($env->version === $decl->version && $decl->schema !== null && Schema::validate($decl->schema, $env->payload)) {
            $this->metrics['poison']++;
            $this->deadLetter($d, $group, 0, 'PSO_DISPATCH_SCHEMA');
            return;
        }
        $trust = $this->settings['trust'];
        $verified = null;
        $privileged = (bool) array_filter($mine, fn ($h) => $h['requireVerified']);
        if ($trust->mode !== 'off' || $privileged) {
            // ownership before authenticity: a message whose envelope names a service that does not publish this event type is refused
            // even when that service's signature is valid (a trusted service, or a leaked key of this one, must not speak for another)
            if (!Trust::producerAllowed($this->source, $decl, $env->source)) {
                $this->metrics['untrusted']++;
                $this->metrics['poison']++;
                $this->log?->warning('message refused: the claimed publisher does not publish this event', ['event' => $env->type, 'id' => $env->id, 'claimedSource' => $env->source, 'publisher' => $decl->from]);
                $this->deadLetter($d, $group, 0, 'PSO_DISPATCH_UNTRUSTED:not-producer');
                return;
            }
            $verdict = $trust->verify($d->channel, $d->body, $d->headers[Trust::HEADER] ?? null, $env->source);
            if ($verdict === 'verified') {
                $verified = $env->source;
            } elseif ($trust->mode === 'required' || $verdict === 'invalid' || $privileged) {
                $this->metrics['untrusted']++;
                $this->metrics['poison']++;
                $this->log?->warning('message refused: the publisher is not authenticated', ['event' => $env->type, 'id' => $env->id, 'claimedSource' => $env->source, 'reason' => $verdict]);
                $this->deadLetter($d, $group, 0, "PSO_DISPATCH_UNTRUSTED:{$verdict}");
                return;
            } else {
                $this->metrics['unverified']++;
            }
        }
        $key = "{$group}:{$env->id}";
        $owner = Envelope::uuid();
        $lease = (int) $this->settings['idempotencyLeaseMs'];
        try {
            $claim = $this->idempotency->claim($key, $owner, $lease);
        } catch (\Throwable $e) {
            $this->log?->error('idempotency store unavailable; the message is not handled and stays with the broker', ['event' => $env->type, 'id' => $env->id]);
            ($this->sleepMs)(250);
            ($d->nack)();
            return;
        }
        if ($claim === 'done') {
            $this->metrics['duplicates']++;
            ($d->ack)();
            return;
        }
        if ($claim === 'busy') {
            $this->metrics['contended']++;
            ($d->nack)();
            return;
        }
        $max = max(1, (int) $this->settings['maxAttempts']);
        $retry = $this->retryPolicy();
        $first = RetryPolicy::attemptOf($d->headers, $group, $max); // a scheduled redelivery carries its attempt number
        $limit = $retry->delayed() ? $first : $max; // delayed: the handler runs once per delivery, the broker schedules the next attempt
        $delay = (float) $this->settings['initialDelayMs'];
        $last = 'error';
        $started = microtime(true);
        // the consumer span, child of the producer's span carried in the envelope
        $span = Tracing::consumer($env->type, $d->channel, $group, $env->id, $env->traceparent, $env->tracestate);
        Correlation::begin($env->correlationId, $span->traceparent());
        try {
            for ($attempt = $first; $attempt <= $limit && !$this->stopping; $attempt++) {
                try {
                    foreach ($mine as $h) {
                        ($h['invoke'])($env->payload, new ConsumeContext($env, $attempt, $group, $verified));
                    }
                } catch (\Throwable $e) {
                    $last = (new \ReflectionClass($e))->getShortName();
                    $this->metrics['failed']++;
                    $this->log?->warning('consumer failed', ['event' => $env->type, 'id' => $env->id, 'attempt' => $attempt, 'error' => $last]);
                    if ($attempt < $limit) {
                        $this->metrics['retried']++;
                        $this->idempotency->renew($key, $owner, $lease); // PHP handlers run synchronously: the lease is renewed between attempts
                        ($this->sleepMs)((int) $delay);
                        $delay = min((float) $this->settings['maxDelayMs'], round($delay * $this->settings['multiplier']));
                    }
                    continue;
                }
                $this->metrics['consumed']++;
                if (!$this->idempotency->complete($key, $owner, (int) $this->settings['idempotencyTtlMs']) || (microtime(true) - $started) * 1000 > $lease) {
                    $this->metrics['leaseLost']++;
                    $this->log?->warning('an event was handled after its claim had expired: another consumer may have handled it as well', ['event' => $env->type, 'id' => $env->id]);
                }
                ($d->ack)();
                return;
            }
            try {
                $this->idempotency->release($key, $owner);
            } catch (\Throwable) {
                // the lease expires on its own
            }
            if ($this->stopping && $attempt <= $max) {
                ($d->nack)();
                return;
            }
            if ($retry->delayed() && $retry->enabled && $first < $max) {
                $this->scheduleRetry($d, $group, $env, $first, $retry->delayFor($first));
                return;
            }
            $span->end(null, null, true);
            $this->deadLetter($d, $group, $max, "handler-failed:{$last}");
        } finally {
            $span->end();
            Correlation::end();
            Tracing::flush(); // a worker exports as it goes: there is no background thread in PHP
        }
    }

    /** retryMode "delayed": the next attempt goes to the broker's delay topology; if that fails the message stays unacknowledged (same attempt). */
    private function scheduleRetry(Delivery $d, string $group, Envelope $env, int $attempt, int $delayMs): void
    {
        $this->metrics['retried']++;
        $headers = RetryPolicy::retryHeaders($d->headers, $d->channel, $group, $attempt + 1, (int) floor(microtime(true) * 1000), $delayMs);
        try {
            if ($d->retryLater === null) {
                throw new DispatchException('PSO_DISPATCH_RETRY_MODE', 'the delivery cannot be scheduled for a delayed retry');
            }
            ($d->retryLater)($headers, $delayMs);
        } catch (\Throwable $e) {
            $this->log?->error('scheduling the delayed retry failed; the message stays unacknowledged', ['event' => $env->type, 'id' => $env->id, 'attempt' => $attempt,
                'error' => (new \ReflectionClass($e))->getShortName()]);
            ($d->nack)();
        }
    }

    private function deadLetter(Delivery $d, string $group, int $attempts, string $reason): void
    {
        if (!$this->settings['deadLetter']) {
            $this->metrics['dropped']++;
            ($d->ack)();
            return;
        }
        try {
            $this->adapter->publishRaw("{$d->channel}.dlq", $d->body, null, ['x-pso-reason' => substr($reason, 0, 200), 'x-pso-attempts' => (string) $attempts,
                'x-pso-group' => $group, 'x-pso-original-channel' => $d->channel, 'x-pso-dead-letter-id' => Envelope::uuid()], null, 'dead');
        } catch (\Throwable) {
            $this->log?->error('dead-letter publish failed; the message stays unacknowledged', ['channel' => $d->channel]);
            ($d->nack)();
            return;
        }
        $this->metrics['deadLettered']++;
        ($d->ack)();
    }
}
