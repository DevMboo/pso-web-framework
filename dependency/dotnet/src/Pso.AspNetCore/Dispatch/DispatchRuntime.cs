using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Logging;
using Pso.Observability;

namespace Pso.Dispatch;

/// <summary>What a handler learns about the message besides its payload.</summary>
/// <param name="VerifiedSource">the publishing service, ONLY when its signature verified: never use Envelope.Source for authorization</param>
public sealed record ConsumeContext(Envelope Envelope, int Attempt, string Group, string? VerifiedSource);

/// <summary>A Dispatch consumer of one event type, resolved from a DI scope per message (a scoped DbContext works as in a request).</summary>
public interface IDispatchHandler<in TPayload>
{
    Task HandleAsync(TPayload payload, ConsumeContext context, CancellationToken ct);
}

/// <summary>The application API: inject it and publish declared events.</summary>
public interface IPsoDispatch
{
    Task<PublishResult> PublishAsync(string type, object payload, PublishOptions? options = null, CancellationToken ct = default);
    /// <summary>Validates and builds the canonical message without sending it (what the transactional outbox stores).</summary>
    PreparedEvent Prepare(string type, object payload, PublishOptions? options = null);
}

public sealed record PublishOptions(string? CorrelationId = null, string? CausationId = null, string? Key = null, string? Id = null);

public sealed record PreparedEvent(Envelope Envelope, string Channel, string? Key, byte[] Body);

public sealed class DispatchMetrics
{
    public long Published, PublishFailed, Consumed, Failed, Retried, DeadLettered, Dropped, Duplicates, Poison, Untrusted, Unverified, Contended, LeaseLost;
}

internal sealed record HandlerRegistration(string Type, string Group, int Concurrency, bool RequireVerified, string Name, Func<IServiceProvider, JsonNode?, ConsumeContext, CancellationToken, Task> Invoke);

/// <summary>
/// The provider-independent runtime, with the semantics of the TypeScript engine: schema-validated publishing with signatures; on the
/// consumer side envelope / version / schema checks, publisher verification, an atomic claim on the event id, retries with exponential
/// back-off and finally <c>&lt;channel&gt;.dlq</c> with the x-pso-* headers. Delivery is at least once.
/// </summary>
public sealed class DispatchRuntime(PsoSettings settings, IDispatchAdapter adapter, EventRegistry registry, IIdempotencyStore idempotency, ILogger<DispatchRuntime> log) : IPsoDispatch
{
    public static readonly JsonSerializerOptions PayloadJson = new(JsonSerializerDefaults.Web);
    private readonly DispatchSettings _s = settings.Dispatch;
    private readonly List<HandlerRegistration> _handlers = [];
    private readonly List<IAsyncDisposable> _subs = [];
    private volatile int _state; // 0 new, 1 started, 2 stopped
    public DispatchMetrics Metrics { get; } = new();
    public IDispatchAdapter Adapter => adapter;
    public EventRegistry Registry => registry;
    public IReadOnlyList<(string Type, string Group, string Name)> Consumers => [.. _handlers.Select(h => (h.Type, h.Group, h.Name))];
    internal IServiceProvider? Services { get; set; }

    internal void Register(HandlerRegistration h)
    {
        if (_state != 0) throw new DispatchException("PSO_DISPATCH_STATE", "consumers must be registered before start");
        if (registry.Get(h.Type) is null) throw new DispatchException("PSO_DISPATCH_CONSUMER", $"\"{h.Type}\" is not a declared event (dispatch/*.events.json)");
        _handlers.Add(h);
    }

    public PreparedEvent Prepare(string type, object payload, PublishOptions? o = null)
    {
        var decl = registry.Get(type) ?? throw new DispatchException("PSO_DISPATCH_UNKNOWN_EVENT", $"event \"{type}\" is not declared in dispatch/*.events.json: declare it before publishing");
        if (!decl.Publish) throw new DispatchException("PSO_DISPATCH_NOT_PUBLISHER", $"event \"{type}\" is declared as consume-only in this service");
        var node = payload as JsonNode ?? JsonSerializer.SerializeToNode(payload, PayloadJson);
        if (decl.Schema is not null)
        {
            var bad = Schema.Validate(decl.Schema, node);
            if (bad.Count > 0) throw new DispatchException("PSO_DISPATCH_SCHEMA", $"payload of \"{type}\" violates its schema: {string.Join("; ", bad.Take(5))}");
        }
        var env = Envelope.Create(type, decl.Version, settings.Service, node, o?.CorrelationId ?? Correlation.Current, o?.CausationId, Correlation.CurrentTraceparent, o?.Id);
        var body = env.Serialize();
        if (body.Length > _s.MaxMessageBytes) throw new DispatchException("PSO_DISPATCH_ENVELOPE_TOO_LARGE", $"event \"{type}\" exceeds {_s.MaxMessageBytes} bytes");
        return new PreparedEvent(env, decl.Channel, o?.Key ?? decl.KeyOf(node), body);
    }

    public IReadOnlyDictionary<string, string> SignatureHeaders(string channel, byte[] body) =>
        _s.Trust.SigningKey is string k ? new Dictionary<string, string> { [DispatchTrust.Header] = DispatchTrust.Sign(k, channel, body) } : new Dictionary<string, string>();

    public async Task<PublishResult> PublishAsync(string type, object payload, PublishOptions? options = null, CancellationToken ct = default)
    {
        // the producer span: the envelope's trace (Prepare reads the current Activity) is this span, consumers continue it
        var channel = registry.Get(type)?.Channel ?? "unknown";
        using var span = Pso.Observability.PsoTracing.Dispatch.StartActivity($"{channel} publish", System.Diagnostics.ActivityKind.Producer);
        span?.SetTag("messaging.system", "pso-dispatch").SetTag("messaging.operation.type", "publish").SetTag("messaging.destination.name", channel).SetTag("pso.event.type", type);
        var p = Prepare(type, payload, options);
        try
        {
            var r = await adapter.PublishRawAsync(p.Channel, p.Body, p.Key, SignatureHeaders(p.Channel, p.Body), p.Envelope.Id, type, ct);
            Interlocked.Increment(ref Metrics.Published);
            return r;
        }
        catch (DispatchException) { Interlocked.Increment(ref Metrics.PublishFailed); throw; }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            Interlocked.Increment(ref Metrics.PublishFailed);
            throw new DispatchException("PSO_DISPATCH_PUBLISH_FAILED", $"publishing \"{type}\" failed ({ex.GetType().Name})", ex);
        }
    }

    public async Task StartAsync(bool consume, CancellationToken ct)
    {
        if (_state != 0) return;
        var privileged = _handlers.Where(h => h.RequireVerified).ToList();
        if (consume && privileged.Count > 0 && _s.Trust.Keys.Count == 0)
            throw new DispatchException("PSO_DISPATCH_TRUST_KEYS", $"{string.Join(", ", privileged.Select(h => h.Name))} require a verified publisher but no verification key is configured: set PSO_DISPATCH_TRUST_KEY_<SERVICE>");
        var policy = _s.RetryPolicy;
        if (consume && policy.Delayed && _handlers.Count > 0 && adapter is not IDelayedRetryAdapter)
            throw new DispatchException("PSO_DISPATCH_RETRY_MODE", $"PSO_DISPATCH_RETRY_MODE=delayed is not supported by the {adapter.Provider} transport: use inline retries");
        await adapter.ConnectAsync(ct);
        if (consume)
        {
            foreach (var g in _handlers.GroupBy(h => (registry.Get(h.Type)!.Channel, h.Group)))
            {
                var hs = g.ToList();
                _subs.Add(await adapter.SubscribeAsync(new Subscription(g.Key.Channel, g.Key.Group, hs.Max(h => h.Concurrency), _s.BatchSize, d => ProcessAsync(d, g.Key.Group, hs),
                    policy.Delayed ? policy.Tiers : null, m => log.LogWarning("{Message} (channel {Channel}, group {Group})", m, g.Key.Channel, g.Key.Group)), ct));
            }
        }
        _state = 1;
    }

    public async Task StopAsync()
    {
        if (_state == 2) return;
        _state = 2;
        try { foreach (var s in _subs) await s.DisposeAsync(); }
        finally { await adapter.DisposeAsync(); }
    }

    private async Task ProcessAsync(Delivery d, string group, List<HandlerRegistration> handlers)
    {
        Envelope env;
        try { env = Envelope.Parse(d.Body, _s.MaxMessageBytes); }
        catch (DispatchException ex) { Interlocked.Increment(ref Metrics.Poison); await DeadLetterAsync(d, group, 0, ex.Code); return; }
        var mine = handlers.Where(h => h.Type == env.Type).ToList();
        if (mine.Count == 0) { await d.Ack(); return; }
        var decl = registry.Get(env.Type)!;
        if (env.Version != decl.Version && !decl.AcceptedVersions.Contains(env.Version)) { Interlocked.Increment(ref Metrics.Poison); await DeadLetterAsync(d, group, 0, "PSO_DISPATCH_UNSUPPORTED_VERSION"); return; }
        if (env.Version == decl.Version && decl.Schema is not null && Schema.Validate(decl.Schema, env.Payload).Count > 0) { Interlocked.Increment(ref Metrics.Poison); await DeadLetterAsync(d, group, 0, "PSO_DISPATCH_SCHEMA"); return; }
        string? verified = null;
        var privileged = mine.Any(h => h.RequireVerified);
        if (_s.Trust.Mode != TrustMode.Off || privileged)
        {
            // ownership before authenticity: a message whose envelope names a service that does not publish this event type is refused even
            // when that service's signature is valid (a trusted service, or a leaked key of this one, must not speak for another)
            if (!DispatchTrust.ProducerAllowed(settings.Service, decl, env.Source))
            {
                Interlocked.Increment(ref Metrics.Untrusted); Interlocked.Increment(ref Metrics.Poison);
                log.LogWarning("message refused: the claimed publisher does not publish this event {Event} {Id} {ClaimedSource} {Publisher}", env.Type, env.Id, env.Source, decl.From);
                await DeadLetterAsync(d, group, 0, "PSO_DISPATCH_UNTRUSTED:not-producer");
                return;
            }
        }
        if (_s.Trust.Mode != TrustMode.Off || privileged)
        {
            var verdict = _s.Trust.Verify(d.Channel, d.Body, d.Headers.GetValueOrDefault(DispatchTrust.Header), env.Source);
            if (verdict == "verified") verified = env.Source;
            else if (_s.Trust.Mode == TrustMode.Required || verdict == "invalid" || privileged)
            {
                Interlocked.Increment(ref Metrics.Untrusted); Interlocked.Increment(ref Metrics.Poison);
                log.LogWarning("message refused: the publisher is not authenticated {Event} {Id} {ClaimedSource} {Reason}", env.Type, env.Id, env.Source, verdict);
                await DeadLetterAsync(d, group, 0, $"PSO_DISPATCH_UNTRUSTED:{verdict}");
                return;
            }
            else Interlocked.Increment(ref Metrics.Unverified);
        }
        var key = $"{group}:{env.Id}";
        var owner = Guid.NewGuid().ToString();
        ClaimResult claim;
        try { claim = await AcquireAsync(key, owner); }
        catch (Exception ex)
        {
            log.LogError("idempotency store unavailable; the message is not handled and stays with the broker {Event} {Id} {Error}", env.Type, env.Id, ex.GetType().Name);
            await Task.Delay(250);
            await d.Nack();
            return;
        }
        if (claim == ClaimResult.Done) { Interlocked.Increment(ref Metrics.Duplicates); await d.Ack(); return; }
        if (claim == ClaimResult.Busy) { Interlocked.Increment(ref Metrics.Contended); await d.Nack(); return; }
        using var renew = new CancellationTokenSource();
        var lost = false;
        var lease = _s.IdempotencyLeaseMs;
        var renewal = Task.Run(async () =>
        {
            try
            {
                while (!renew.IsCancellationRequested)
                {
                    await Task.Delay(Math.Max(5, lease / 3), renew.Token);
                    try { if (!await idempotency.RenewAsync(key, owner, lease) && !lost) { lost = true; log.LogWarning("the claim on an event id expired while its handler was still running {Key}", key); } }
                    catch (Exception ex) when (ex is not OperationCanceledException) { /* retried at the next tick */ }
                }
            }
            catch (OperationCanceledException) { }
        });
        var max = Math.Max(1, _s.MaxAttempts);
        var policy = _s.RetryPolicy;
        // a redelivery scheduled for this group carries the attempt it runs (x-pso-attempt); otherwise attempt 1
        var attempt = DispatchRetry.AttemptOf(d.Headers, group, max) - 1;
        var delay = (double)_s.InitialDelayMs;
        var last = "error";
        using var ambient = Correlation.Begin(env.CorrelationId, env.Traceparent);
        try
        {
            while (attempt < max && _state != 2)
            {
                attempt++;
                try
                {
                    // the consumer span: a child of the producer's span carried in the envelope
                    using var span = Pso.Observability.PsoTracing.Dispatch.StartActivity($"{d.Channel} process", System.Diagnostics.ActivityKind.Consumer, Pso.Observability.PsoTracing.ParentOf(env.Traceparent, env.Tracestate));
                    span?.SetTag("messaging.system", "pso-dispatch").SetTag("messaging.operation.type", "process").SetTag("messaging.destination.name", d.Channel)
                        .SetTag("messaging.consumer.group.name", group).SetTag("messaging.message.id", env.Id).SetTag("pso.event.type", env.Type).SetTag("pso.dispatch.attempt", attempt);
                    foreach (var h in mine) await h.Invoke(Services!, env.Payload, new ConsumeContext(env, attempt, group, verified), CancellationToken.None);
                }
                catch (Exception ex)
                {
                    last = ex.GetType().Name;
                    Interlocked.Increment(ref Metrics.Failed);
                    log.LogWarning("consumer failed {Event} {Id} {Attempt} {Error}", env.Type, env.Id, attempt, last);
                    if (policy.Delayed) break; // one run per delivery: the broker brings it back
                    if (attempt < max) { Interlocked.Increment(ref Metrics.Retried); await Task.Delay((int)delay); delay = Math.Min(_s.MaxDelayMs, Math.Round(delay * _s.Multiplier)); }
                    continue;
                }
                Interlocked.Increment(ref Metrics.Consumed);
                renew.Cancel();
                await FinishAsync(key, owner, env, lost);
                await d.Ack();
                return;
            }
            renew.Cancel();
            try { await idempotency.ReleaseAsync(key, owner); } catch (Exception) { /* the lease expires on its own */ }
            if (_state == 2 && attempt < max) { await d.Nack(); return; }
            if (policy.Delayed && attempt < max) { await ScheduleRetryAsync(d, group, env, attempt, policy); return; }
            await DeadLetterAsync(d, group, attempt, $"handler-failed:{last}");
        }
        finally
        {
            renew.Cancel();
            await renewal;
        }
    }

    /// <summary>Delayed mode: the broker brings the message back for attempt+1 after delayFor(attempt); the original is acknowledged only after
    /// the broker accepted the scheduled copy. When scheduling fails the message is not acknowledged (redelivered, same attempt).</summary>
    private async Task ScheduleRetryAsync(Delivery d, string group, Envelope env, int attempt, DispatchRetryPolicy policy)
    {
        Interlocked.Increment(ref Metrics.Retried);
        var wait = policy.DelayFor(attempt);
        var headers = DispatchRetry.RetryHeaders(d.Headers, d.Channel, group, attempt + 1, DispatchRetry.NowMs() + wait);
        try
        {
            if (d.RetryLater is null) throw new DispatchException("PSO_DISPATCH_RETRY_MODE", "the transport did not offer delayed redelivery for this message");
            await d.RetryLater(wait, headers);
        }
        catch (Exception ex)
        {
            log.LogError("scheduling a delayed retry failed; the message stays unacknowledged {Event} {Id} {Attempt} {Error}", env.Type, env.Id, attempt + 1, ex.GetType().Name);
            await d.Nack();
        }
    }

    private async Task<ClaimResult> AcquireAsync(string key, string owner)
    {
        var lease = _s.IdempotencyLeaseMs;
        var deadline = DateTime.UtcNow.AddMilliseconds(lease + 1000);
        while (true)
        {
            var r = await idempotency.ClaimAsync(key, owner, lease);
            if (r != ClaimResult.Busy) return r;
            if (_state == 2 || DateTime.UtcNow >= deadline) return ClaimResult.Busy;
            await Task.Delay(Math.Min(200, Math.Max(10, lease / 10)));
        }
    }

    private async Task FinishAsync(string key, string owner, Envelope env, bool lost)
    {
        for (var i = 0; ; i++)
        {
            try
            {
                if (!await idempotency.CompleteAsync(key, owner, _s.IdempotencyTtlMs) || lost)
                {
                    Interlocked.Increment(ref Metrics.LeaseLost);
                    log.LogWarning("an event was handled after its claim had expired: another consumer may have handled it as well {Event} {Id}", env.Type, env.Id);
                }
                return;
            }
            catch (Exception ex)
            {
                if (i >= 2) { log.LogError("the event was handled but its completion could not be recorded {Event} {Id} {Error}", env.Type, env.Id, ex.GetType().Name); return; }
                await Task.Delay(100 * (i + 1));
            }
        }
    }

    private async Task DeadLetterAsync(Delivery d, string group, int attempts, string reason)
    {
        if (!_s.DeadLetter) { Interlocked.Increment(ref Metrics.Dropped); log.LogError("message dropped (dead-letter disabled) {Channel} {Reason}", d.Channel, reason); await d.Ack(); return; }
        try
        {
            await adapter.PublishRawAsync($"{d.Channel}.dlq", d.Body, null, new Dictionary<string, string>
            {
                ["x-pso-reason"] = reason.Length > 200 ? reason[..200] : reason, ["x-pso-attempts"] = attempts.ToString(System.Globalization.CultureInfo.InvariantCulture),
                ["x-pso-group"] = group, ["x-pso-original-channel"] = d.Channel, ["x-pso-dead-letter-id"] = Guid.NewGuid().ToString(),
            }, null, "dead", CancellationToken.None);
        }
        catch (Exception ex)
        {
            log.LogError("dead-letter publish failed; the message stays unacknowledged {Channel} {Error}", d.Channel, ex.GetType().Name);
            await d.Nack();
            return;
        }
        Interlocked.Increment(ref Metrics.DeadLettered);
        await d.Ack();
    }
}
