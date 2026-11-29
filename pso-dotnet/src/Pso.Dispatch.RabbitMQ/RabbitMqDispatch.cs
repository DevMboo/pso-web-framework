using RabbitMQ.Client;
using RabbitMQ.Client.Events;
using RabbitMQ.Client.Exceptions;

namespace Pso.Dispatch.RabbitMQ;

/// <summary>
/// RabbitMQ, topology-identical to every other runtime: durable topic exchange <c>pso.&lt;channel&gt;</c> (routing key = event type), one durable
/// queue <c>pso.&lt;channel&gt;.&lt;group&gt;</c> per group bound with <c>#</c>, persistent messages with publisher confirms and <c>mandatory</c>,
/// manual acknowledgements, prefetch = concurrency, a durable <c>&lt;channel&gt;.dlq</c> exchange and queue; a failed message goes back after a pause.
/// </summary>
public sealed class RabbitMqAdapter(string url, string exchangePrefix = "pso.") : IDispatchAdapter
{
    public const string Ack = "publisher confirm for a persistent message routed to a durable queue";
    private IConnection? _conn;
    private IChannel? _pub;
    private readonly SemaphoreSlim _pubLock = new(1, 1);
    private readonly HashSet<string> _declared = [];
    public string Provider => "rabbitmq";

    private string Ex(string channel) => exchangePrefix + channel;

    public async Task ConnectAsync(CancellationToken ct)
    {
        try
        {
            var f = new ConnectionFactory { Uri = new Uri(url), AutomaticRecoveryEnabled = true, TopologyRecoveryEnabled = true, RequestedHeartbeat = TimeSpan.FromSeconds(15), ClientProvidedName = "pso" };
            _conn = await f.CreateConnectionAsync(ct);
            _pub = await _conn.CreateChannelAsync(new CreateChannelOptions(publisherConfirmationsEnabled: true, publisherConfirmationTrackingEnabled: true), ct);
        }
        catch (Exception ex) when (ex is BrokerUnreachableException or OperationInterruptedException or IOException or UriFormatException or ArgumentException)
        {
            throw new DispatchException("PSO_DISPATCH_CONNECT", $"cannot connect to RabbitMQ ({ex.GetType().Name})", ex);
        }
    }

    private async Task DeclareExchange(IChannel ch, string channel, CancellationToken ct)
    {
        await ch.ExchangeDeclareAsync(Ex(channel), ExchangeType.Topic, durable: true, autoDelete: false, cancellationToken: ct);
    }

    private async Task DeclareDlq(string channel, CancellationToken ct)
    {
        if (!_declared.Add(channel)) return;
        await DeclareExchange(_pub!, channel, ct);
        await _pub!.QueueDeclareAsync(Ex(channel), durable: true, exclusive: false, autoDelete: false, cancellationToken: ct);
        await _pub!.QueueBindAsync(Ex(channel), Ex(channel), "#", cancellationToken: ct);
    }

    public async Task<PublishResult> PublishRawAsync(string channel, byte[] body, string? key, IReadOnlyDictionary<string, string>? headers, string? id, string? routingKey, CancellationToken ct)
    {
        if (_pub is null) throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected");
        var messageId = id ?? $"raw-{Guid.NewGuid():N}";
        var props = new BasicProperties { Persistent = true, ContentType = "application/json", MessageId = messageId, Headers = (headers ?? new Dictionary<string, string>()).ToDictionary(kv => kv.Key, kv => (object?)kv.Value) };
        await _pubLock.WaitAsync(ct);
        try
        {
            if (channel.EndsWith(".dlq", StringComparison.Ordinal)) await DeclareDlq(channel, ct);
            await DeclareExchange(_pub, channel, ct);
            await _pub.BasicPublishAsync(Ex(channel), routingKey ?? "dead", mandatory: true, props, body, ct);
        }
        catch (PublishException ex) when (ex.IsReturn)
        {
            throw new DispatchException("PSO_DISPATCH_UNROUTABLE", $"no queue is bound to \"{channel}\" yet (no consumer group has declared its queue): the message was not accepted", ex);
        }
        finally { _pubLock.Release(); }
        return new PublishResult(id ?? messageId, channel, "rabbitmq", Ack);
    }

    public async Task<IAsyncDisposable> SubscribeAsync(Subscription s, CancellationToken ct)
    {
        if (_conn is null) throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "RabbitMQ adapter is not connected");
        var ch = await _conn.CreateChannelAsync(cancellationToken: ct);
        await ch.BasicQosAsync(0, (ushort)Math.Max(1, s.Concurrency), false, ct);
        await DeclareExchange(ch, s.Channel, ct);
        var queue = $"{Ex(s.Channel)}.{s.Group}";
        await ch.QueueDeclareAsync(queue, durable: true, exclusive: false, autoDelete: false, cancellationToken: ct);
        await ch.QueueBindAsync(queue, Ex(s.Channel), "#", cancellationToken: ct);
        await _pubLock.WaitAsync(ct);
        try { await DeclareDlq($"{s.Channel}.dlq", ct); } finally { _pubLock.Release(); }
        var inFlight = 0;
        var consumer = new AsyncEventingBasicConsumer(ch);
        consumer.ReceivedAsync += async (_, ea) =>
        {
            Interlocked.Increment(ref inFlight);
            var headers = (ea.BasicProperties.Headers ?? new Dictionary<string, object?>()).ToDictionary(kv => kv.Key, kv => kv.Value is byte[] b ? System.Text.Encoding.UTF8.GetString(b) : kv.Value?.ToString() ?? "");
            var tag = ea.DeliveryTag;
            var d = new Delivery(s.Channel, ea.Body.ToArray(), headers,
                async () => { try { await ch.BasicAckAsync(tag, false); } finally { Interlocked.Decrement(ref inFlight); } },
                async () =>
                {
                    Interlocked.Decrement(ref inFlight);
                    await Task.Delay(1000); // never an immediate requeue loop
                    try { await ch.BasicNackAsync(tag, false, true); } catch (Exception) { /* channel closed: the broker requeues unacknowledged messages */ }
                });
            try { await s.OnMessage(d); } catch { await d.Nack(); }
        };
        var consumerTag = await ch.BasicConsumeAsync(queue, autoAck: false, consumer, ct);
        return new Stopper(async () =>
        {
            try { await ch.BasicCancelAsync(consumerTag); } catch (Exception) { /* already gone */ }
            var end = DateTime.UtcNow.AddSeconds(10);
            while (Volatile.Read(ref inFlight) > 0 && DateTime.UtcNow < end) await Task.Delay(10);
            try { await ch.CloseAsync(); } catch (Exception) { /* already closed */ }
        });
    }

    public Task<DispatchHealth> HealthAsync(CancellationToken ct) =>
        Task.FromResult(_conn is { IsOpen: true } ? new DispatchHealth(true, "connection open") : new DispatchHealth(false, _conn is null ? "not connected" : "connection lost; reconnecting"));

    public async ValueTask DisposeAsync()
    {
        try { if (_pub is not null) await _pub.CloseAsync(); } catch (Exception) { /* closing */ }
        try { if (_conn is not null) await _conn.CloseAsync(); } catch (Exception) { /* closing */ }
    }

    private sealed class Stopper(Func<Task> stop) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync() => await stop();
    }
}

public sealed class RabbitMqDispatchProvider : IDispatchProvider
{
    public string Name => "rabbitmq";
    public IDispatchAdapter CreateAdapter(PsoSettings s, IServiceProvider services) => new RabbitMqAdapter(s.Dispatch.RabbitMqUrl, s.Dispatch.ExchangePrefix);
}

public static class RabbitMqDispatchExtensions
{
    /// <summary>PSO Dispatch over RabbitMQ (PSO_DISPATCH_PROVIDER=rabbitmq).</summary>
    public static PsoBuilder AddRabbitMqDispatch(this PsoBuilder pso) => pso.AddDispatchProvider(new RabbitMqDispatchProvider());
}
