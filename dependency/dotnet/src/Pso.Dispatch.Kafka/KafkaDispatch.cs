using Confluent.Kafka;
using Confluent.Kafka.Admin;

namespace Pso.Dispatch.Kafka;

/// <summary>
/// Kafka (and Redpanda): topic = channel, key = the event key (ordering per key / partition only), producer acks=all with idempotence,
/// consumer groups from the earliest offset, offsets committed only AFTER the handler succeeded or the message was dead-lettered
/// (<c>&lt;channel&gt;.dlq</c> topic). A message being retried blocks the later messages of its partition.
/// </summary>
public sealed class KafkaAdapter(string[] brokers, string clientId, bool ssl = false, int partitions = 1, short replicationFactor = 1) : IDispatchAdapter, IDelayedRetryAdapter, IDispatchBacklogProbe
{
    public const string Ack = "acks=all: acknowledged by all in-sync replicas (durability depends on min.insync.replicas)";
    private IProducer<string?, byte[]>? _producer;
    private IAdminClient? _admin;
    private readonly HashSet<string> _topics = [];
    private readonly SemaphoreSlim _topicLock = new(1, 1);
    private readonly List<(CancellationTokenSource Cts, Task Loop)> _loops = [];
    public string Provider => "kafka";

    private ClientConfig Base() => new() { BootstrapServers = string.Join(",", brokers), ClientId = clientId, SecurityProtocol = ssl ? SecurityProtocol.Ssl : SecurityProtocol.Plaintext };

    public async Task ConnectAsync(CancellationToken ct)
    {
        try
        {
            _producer = new ProducerBuilder<string?, byte[]>(new ProducerConfig(Base()) { Acks = Acks.All, EnableIdempotence = true, MessageTimeoutMs = 30_000 }).Build();
            _admin = new AdminClientBuilder(new AdminClientConfig(Base())).Build();
            _ = _admin.GetMetadata(TimeSpan.FromSeconds(15));
            await Task.CompletedTask;
        }
        catch (KafkaException ex) { throw new DispatchException("PSO_DISPATCH_CONNECT", $"cannot connect to Kafka ({ex.Error.Code})", ex); }
    }

    private async Task EnsureTopic(string topic)
    {
        if (_topics.Contains(topic)) return;
        await _topicLock.WaitAsync();
        try
        {
            if (_topics.Contains(topic)) return;
            var md = _admin!.GetMetadata(topic, TimeSpan.FromSeconds(10));
            if (md.Topics.All(t => t.Topic != topic || t.Error.Code == ErrorCode.UnknownTopicOrPart))
            {
                try { await _admin.CreateTopicsAsync([new TopicSpecification { Name = topic, NumPartitions = partitions, ReplicationFactor = replicationFactor }]); }
                catch (CreateTopicsException ex) when (ex.Results.All(r => r.Error.Code is ErrorCode.TopicAlreadyExists or ErrorCode.NoError)) { }
            }
            _topics.Add(topic);
        }
        finally { _topicLock.Release(); }
    }

    public async Task<PublishResult> PublishRawAsync(string channel, byte[] body, string? key, IReadOnlyDictionary<string, string>? headers, string? id, string? routingKey, CancellationToken ct)
    {
        if (_producer is null) throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected");
        await EnsureTopic(channel);
        var h = new Headers();
        foreach (var (k, v) in headers ?? new Dictionary<string, string>()) h.Add(k, System.Text.Encoding.UTF8.GetBytes(v));
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                var r = await _producer.ProduceAsync(channel, new Message<string?, byte[]> { Key = key, Value = body, Headers = h }, ct);
                return new PublishResult(id ?? $"{r.Partition.Value}:{r.Offset.Value}", channel, "kafka", Ack, $"{r.Partition.Value}:{r.Offset.Value}");
            }
            catch (ProduceException<string?, byte[]> ex) when (attempt < 6 && ex.Error.Code is ErrorCode.UnknownTopicOrPart or ErrorCode.LeaderNotAvailable or ErrorCode.NotLeaderForPartition)
            {
                await Task.Delay(200 * (attempt + 1), ct); // metadata is briefly inconsistent while a topic is created
            }
        }
    }

    public async Task<IAsyncDisposable> SubscribeAsync(Subscription s, CancellationToken ct)
    {
        await EnsureTopic(s.Channel);
        var consumer = new ConsumerBuilder<string?, byte[]>(new ConsumerConfig(Base())
        {
            GroupId = s.Group, EnableAutoCommit = false, AutoOffsetReset = AutoOffsetReset.Earliest, SessionTimeoutMs = 15_000, HeartbeatIntervalMs = 3_000, MaxPollIntervalMs = 300_000,
        }).Build();
        consumer.Subscribe(s.Channel);
        var cts = new CancellationTokenSource();
        var loop = Task.Factory.StartNew(async () =>
        {
            while (!cts.IsCancellationRequested)
            {
                ConsumeResult<string?, byte[]>? rec;
                try { rec = consumer.Consume(TimeSpan.FromMilliseconds(500)); }
                catch (ConsumeException) { await Task.Delay(500); continue; }
                catch (OperationCanceledException) { break; }
                if (rec is null || rec.IsPartitionEOF) continue;
                var acked = false;
                var headers = rec.Message.Headers?.ToDictionary(x => x.Key, x => System.Text.Encoding.UTF8.GetString(x.GetValueBytes())) ?? [];
                var d = new Delivery(s.Channel, rec.Message.Value ?? [], headers,
                    () => { consumer.Commit([new TopicPartitionOffset(rec.TopicPartition, rec.Offset + 1)]); acked = true; return Task.CompletedTask; },
                    () => Task.CompletedTask, RetryLater(s, consumer, rec, () => acked = true));
                try { await s.OnMessage(d); } catch (Exception) { /* not acknowledged */ }
                if (!acked)
                {
                    // re-deliver from the uncommitted offset: the partition never moves past an unprocessed message
                    consumer.Seek(rec.TopicPartitionOffset);
                    try { await Task.Delay(1000, cts.Token); } catch (OperationCanceledException) { break; }
                }
            }
            consumer.Close();
            consumer.Dispose();
        }, TaskCreationOptions.LongRunning).Unwrap();
        _loops.Add((cts, loop));
        var retryLoop = s.RetryTiers is { Count: > 0 } ? await RetryConsumer(s, cts) : Task.CompletedTask;
        return new Stopper(async () => { await cts.CancelAsync(); await loop; await retryLoop; });
    }

    /// <summary>Delayed redelivery: produce to the tier topic (acks=all, same key, same body), then commit the original offset.</summary>
    private Func<int, IReadOnlyDictionary<string, string>, Task>? RetryLater(Subscription s, IConsumer<string?, byte[]> consumer, ConsumeResult<string?, byte[]> rec, Action acked) =>
        s.RetryTiers is not { Count: > 0 } ? null : async (delayMs, retryHeaders) =>
        {
            await PublishRawAsync(DispatchRetry.KafkaRetryTopic(s.Channel, s.Group, delayMs), rec.Message.Value ?? [], rec.Message.Key, retryHeaders, null, null, CancellationToken.None);
            consumer.Commit([new TopicPartitionOffset(rec.TopicPartition, rec.Offset + 1)]);
            acked();
        };

    /// <summary>
    /// The consumer of the subscription's tier topics (group <c>&lt;group&gt;.retry</c>): a message not yet due pauses its partition, which is
    /// rewound to it and resumed at the due time (no sleeping in the handler path; heartbeats continue); a due one is handled as a delivery of
    /// the original channel.
    /// </summary>
    private async Task<Task> RetryConsumer(Subscription s, CancellationTokenSource cts)
    {
        var topics = s.RetryTiers!.Select(ms => DispatchRetry.KafkaRetryTopic(s.Channel, s.Group, ms)).ToList();
        foreach (var t in topics) await EnsureTopic(t);
        var paused = new Dictionary<TopicPartition, long>();
        var consumer = new ConsumerBuilder<string?, byte[]>(new ConsumerConfig(Base())
        {
            GroupId = DispatchRetry.KafkaRetryGroup(s.Group), EnableAutoCommit = false, AutoOffsetReset = AutoOffsetReset.Earliest, SessionTimeoutMs = 15_000, HeartbeatIntervalMs = 3_000, MaxPollIntervalMs = 300_000,
        }).SetPartitionsRevokedHandler((_, parts) => { foreach (var p in parts) paused.Remove(p.TopicPartition); }).Build();
        consumer.Subscribe(topics);
        var loop = Task.Factory.StartNew(async () =>
        {
            while (!cts.IsCancellationRequested)
            {
                var now = DispatchRetry.NowMs();
                var ready = paused.Where(kv => kv.Value <= now).Select(kv => kv.Key).ToList();
                if (ready.Count > 0)
                {
                    foreach (var tp in ready) paused.Remove(tp);
                    try { consumer.Resume(ready); } catch (KafkaException) { /* revoked meanwhile */ }
                }
                var wait = paused.Count == 0 ? 500 : Math.Clamp(paused.Values.Min() - now, 10, 500);
                ConsumeResult<string?, byte[]>? rec;
                try { rec = consumer.Consume(TimeSpan.FromMilliseconds(wait)); }
                catch (ConsumeException) { await Task.Delay(500); continue; }
                catch (OperationCanceledException) { break; }
                if (rec is null || rec.IsPartitionEOF || paused.ContainsKey(rec.TopicPartition)) continue;
                var headers = rec.Message.Headers?.ToDictionary(x => x.Key, x => System.Text.Encoding.UTF8.GetString(x.GetValueBytes())) ?? [];
                if (DispatchRetry.DueOf(headers) is long due && due > DispatchRetry.NowMs())
                {
                    // not yet due: rewind the partition to this message and resume it at the due time
                    try { consumer.Pause([rec.TopicPartition]); consumer.Seek(rec.TopicPartitionOffset); paused[rec.TopicPartition] = due; }
                    catch (KafkaException) { /* revoked meanwhile: the new owner reads it from the committed offset */ }
                    continue;
                }
                var acked = false;
                var d = new Delivery(s.Channel, rec.Message.Value ?? [], headers,
                    () => { consumer.Commit([new TopicPartitionOffset(rec.TopicPartition, rec.Offset + 1)]); acked = true; return Task.CompletedTask; },
                    () => Task.CompletedTask, RetryLater(s, consumer, rec, () => acked = true));
                try { await s.OnMessage(d); } catch (Exception) { /* not acknowledged */ }
                if (!acked)
                {
                    consumer.Seek(rec.TopicPartitionOffset);
                    try { await Task.Delay(1000, cts.Token); } catch (OperationCanceledException) { break; }
                }
            }
            consumer.Close();
            consumer.Dispose();
        }, TaskCreationOptions.LongRunning).Unwrap();
        _loops.Add((cts, loop));
        return loop;
    }

    /// <summary>The partitions of a topic; empty when the topic does not exist.</summary>
    private List<TopicPartition> PartitionsOf(IAdminClient admin, string topic)
    {
        var md = admin.GetMetadata(topic, TimeSpan.FromSeconds(10)).Topics.FirstOrDefault(t => t.Topic == topic);
        if (md is null || md.Error.Code == ErrorCode.UnknownTopicOrPart) return [];
        if (md.Error.Code != ErrorCode.NoError) throw new KafkaException(md.Error);
        return [.. md.Partitions.Select(p => new TopicPartition(topic, new Partition(p.PartitionId)))];
    }

    private static async Task<Dictionary<int, long>> OffsetsOf(IAdminClient admin, List<TopicPartition> parts, OffsetSpec spec)
    {
        var r = await admin.ListOffsetsAsync(parts.Select(p => new TopicPartitionOffsetSpec { TopicPartition = p, OffsetSpec = spec }));
        return r.ResultInfos.ToDictionary(i => i.TopicPartitionOffsetError.Partition.Value, i => i.TopicPartitionOffsetError.Offset.Value);
    }

    /// <summary>Backlog probe (Dispatch/Backlog.cs): end offset minus committed offset per partition; a partition the group never committed
    /// counts from its first retained offset.</summary>
    public async Task<ConsumerBacklogReading> ConsumerBacklogAsync(string channel, string group, CancellationToken ct)
    {
        var admin = _admin ?? throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected");
        var parts = PartitionsOf(admin, channel);
        if (parts.Count == 0) return new(0, null);
        var high = await OffsetsOf(admin, parts, OffsetSpec.Latest());
        var low = await OffsetsOf(admin, parts, OffsetSpec.Earliest());
        var committed = (await admin.ListConsumerGroupOffsetsAsync([new ConsumerGroupTopicPartitions(group, parts)]))
            .SelectMany(g => g.Partitions).Where(p => p.Error.Code == ErrorCode.NoError).ToDictionary(p => p.Partition.Value, p => p.Offset.Value);
        long lag = 0;
        foreach (var p in parts)
        {
            var from = committed.TryGetValue(p.Partition.Value, out var c) && c >= 0 ? c : low.GetValueOrDefault(p.Partition.Value);
            lag += Math.Max(0, high.GetValueOrDefault(p.Partition.Value) - from);
        }
        return new(lag, null);
    }

    /// <summary>Backlog probe: records retained in the dead-letter topic (0 when it does not exist yet: nothing was dead-lettered).</summary>
    public async Task<long> DeadLetterDepthAsync(string deadLetterChannel, CancellationToken ct)
    {
        var admin = _admin ?? throw new DispatchException("PSO_DISPATCH_NOT_CONNECTED", "Kafka adapter is not connected");
        var parts = PartitionsOf(admin, deadLetterChannel);
        if (parts.Count == 0) return 0;
        var high = await OffsetsOf(admin, parts, OffsetSpec.Latest());
        var low = await OffsetsOf(admin, parts, OffsetSpec.Earliest());
        return parts.Sum(p => Math.Max(0, high.GetValueOrDefault(p.Partition.Value) - low.GetValueOrDefault(p.Partition.Value)));
    }

    public Task<DispatchHealth> HealthAsync(CancellationToken ct)
    {
        try { _ = _admin?.GetMetadata(TimeSpan.FromSeconds(5)); return Task.FromResult(_admin is null ? new DispatchHealth(false, "not connected") : new DispatchHealth(true, "metadata answered")); }
        catch (KafkaException ex) { return Task.FromResult(new DispatchHealth(false, $"metadata failed ({ex.Error.Code})")); }
    }

    public async ValueTask DisposeAsync()
    {
        foreach (var (c, l) in _loops) { await c.CancelAsync(); try { await l; } catch (Exception) { /* stopping */ } }
        _producer?.Flush(TimeSpan.FromSeconds(5));
        _producer?.Dispose();
        _admin?.Dispose();
    }

    private sealed class Stopper(Func<Task> stop) : IAsyncDisposable
    {
        public async ValueTask DisposeAsync() => await stop();
    }
}

public sealed class KafkaDispatchProvider : IDispatchProvider
{
    public string Name => "kafka";
    public IDispatchAdapter CreateAdapter(PsoSettings s, IServiceProvider services) => new KafkaAdapter(s.Dispatch.KafkaBrokers, s.Service, s.Dispatch.KafkaSsl);
}

public static class KafkaDispatchExtensions
{
    /// <summary>PSO Dispatch over Kafka or Redpanda (PSO_DISPATCH_PROVIDER=kafka).</summary>
    public static PsoBuilder AddKafkaDispatch(this PsoBuilder pso) => pso.AddDispatchProvider(new KafkaDispatchProvider());
}
