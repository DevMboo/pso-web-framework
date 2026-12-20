using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Pso.Dispatch;

namespace Pso.EntityFrameworkCore;

/// <summary>A row of <c>pso_outbox</c> (the table and columns of the Spring starter and every other runtime).</summary>
public sealed class OutboxMessage
{
    public string Id { get; set; } = "";
    public string Channel { get; set; } = "";
    public string? EventKey { get; set; }
    public string Envelope { get; set; } = "";
    public DateTime CreatedAt { get; set; }
    public int Attempts { get; set; }
    public DateTime NextAttemptAt { get; set; }
    public string? LastError { get; set; }
    public DateTime? PublishedAt { get; set; }
    public DateTime? FailedAt { get; set; }
}

public static class PsoModelBuilderExtensions
{
    // The shared table uses "timestamp without time zone" holding UTC (as the Spring, Laravel and Python outboxes write it). Npgsql refuses a
    // DateTime of Kind=Utc for that type, so the instant is stored as its UTC wall-clock time and read back as Kind=Utc.
    private static readonly Microsoft.EntityFrameworkCore.Storage.ValueConversion.ValueConverter<DateTime, DateTime> Utc =
        new(v => DateTime.SpecifyKind(v.Kind == DateTimeKind.Local ? v.ToUniversalTime() : v, DateTimeKind.Unspecified), v => DateTime.SpecifyKind(v, DateTimeKind.Utc));
    private static readonly Microsoft.EntityFrameworkCore.Storage.ValueConversion.ValueConverter<DateTime?, DateTime?> UtcOrNull =
        new(v => v == null ? null : DateTime.SpecifyKind(v.Value.Kind == DateTimeKind.Local ? v.Value.ToUniversalTime() : v.Value, DateTimeKind.Unspecified), v => v == null ? null : DateTime.SpecifyKind(v.Value, DateTimeKind.Utc));

    /// <summary>Maps <c>pso_outbox</c> in the application's model, so its migrations create the table next to the business tables.</summary>
    public static ModelBuilder AddPsoOutbox(this ModelBuilder m)
    {
        m.Entity<OutboxMessage>(e =>
        {
            e.ToTable("pso_outbox");
            e.HasKey(x => x.Id);
            e.Property(x => x.Id).HasColumnName("id").HasMaxLength(128);
            e.Property(x => x.Channel).HasColumnName("channel").HasMaxLength(100).IsRequired();
            e.Property(x => x.EventKey).HasColumnName("event_key").HasMaxLength(256);
            e.Property(x => x.Envelope).HasColumnName("envelope").IsRequired();
            e.Property(x => x.CreatedAt).HasConversion(Utc).HasColumnName("created_at").HasColumnType("timestamp without time zone");
            e.Property(x => x.Attempts).HasColumnName("attempts").HasDefaultValue(0);
            e.Property(x => x.NextAttemptAt).HasConversion(Utc).HasColumnName("next_attempt_at").HasColumnType("timestamp without time zone");
            e.Property(x => x.LastError).HasColumnName("last_error").HasMaxLength(200);
            e.Property(x => x.PublishedAt).HasConversion(UtcOrNull).HasColumnName("published_at").HasColumnType("timestamp without time zone");
            e.Property(x => x.FailedAt).HasConversion(UtcOrNull).HasColumnName("failed_at").HasColumnType("timestamp without time zone");
            e.HasIndex(x => x.NextAttemptAt).HasDatabaseName("pso_outbox_pending").HasFilter("published_at IS NULL AND failed_at IS NULL");
        });
        return m;
    }
}

/// <summary>Durable channel events: stored with the data, relayed to Dispatch at least once, delivered to browsers by the orchestrator.</summary>
public static class PsoOutboxChannelExtensions
{
    /// <summary>Stores a PSO Channels event in the caller's unit of work (written by the same <c>SaveChangesAsync</c> as the data).</summary>
    /// <returns>the channel event id</returns>
    public static string AddChannelEvent(this IPsoOutbox outbox, Pso.Channels.IPsoChannels channels, string channel, string type, object payload, string? id = null)
    {
        var m = channels.Message(channel, type, payload, id);
        outbox.Add(Pso.Channels.PsoChannels.DispatchEvent, m, new PublishOptions(Key: channel));
        return (string)m["id"]!;
    }
}

/// <summary>Stores events in the caller's unit of work: they are written by the same <c>SaveChangesAsync</c> as the data.</summary>
public interface IPsoOutbox
{
    /// <returns>the event id (consumers deduplicate on it)</returns>
    string Add(string type, object payload, PublishOptions? options = null);
}

internal sealed class PsoOutbox<TContext>(TContext db, IServiceProvider services) : IPsoOutbox where TContext : DbContext
{
    public string Add(string type, object payload, PublishOptions? options = null)
    {
        var dispatch = services.GetService<IPsoDispatch>() ?? throw new DispatchException("PSO_DISPATCH_DISABLED",
            $"cannot store \"{type}\" in the outbox: dispatch is disabled (PSO_DISPATCH_ENABLED=false); nothing was saved");
        var p = dispatch.Prepare(type, payload, options);
        var now = DateTime.UtcNow;
        db.Set<OutboxMessage>().Add(new OutboxMessage { Id = p.Envelope.Id, Channel = p.Channel, EventKey = p.Key, Envelope = System.Text.Encoding.UTF8.GetString(p.Body), CreatedAt = now, NextAttemptAt = now });
        return p.Envelope.Id;
    }
}

/// <summary>
/// Publishes pending rows and marks them published only after the broker acknowledged them. Never lost once committed; possibly published
/// twice (same event id) after a crash between the acknowledgement and the update. Several instances may relay at once (SKIP LOCKED).
/// </summary>
internal sealed class OutboxRelay<TContext>(IServiceScopeFactory scopes, DispatchRuntime dispatch, PsoSettings settings, ILogger<OutboxRelay<TContext>> log) : BackgroundService where TContext : DbContext
{
    public long Relayed, Failures, GaveUp;

    internal async Task<int> RelayOnceAsync(CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<TContext>();
        var s = settings.Dispatch;
        await using var tx = await db.Database.BeginTransactionAsync(ct);
        var now = DateTime.UtcNow;
        var set = db.Set<OutboxMessage>();
        // a raw DateTime parameter is sent as timestamptz (UTC only): converted to the column's UTC wall-clock time in SQL, whatever the session time zone
        List<OutboxMessage> rows = db.Database.ProviderName?.Contains("Npgsql", StringComparison.Ordinal) == true
            ? await set.FromSqlRaw("SELECT * FROM pso_outbox WHERE published_at IS NULL AND failed_at IS NULL AND next_attempt_at <= ({0} AT TIME ZONE 'UTC') ORDER BY created_at LIMIT {1} FOR UPDATE SKIP LOCKED", now, s.OutboxBatchSize).ToListAsync(ct)
            : await set.Where(x => x.PublishedAt == null && x.FailedAt == null && x.NextAttemptAt <= now).OrderBy(x => x.CreatedAt).Take(s.OutboxBatchSize).ToListAsync(ct);
        var done = 0;
        foreach (var r in rows)
        {
            var body = System.Text.Encoding.UTF8.GetBytes(r.Envelope);
            try
            {
                var type = Dispatch.Envelope.Parse(body).Type;
                await dispatch.Adapter.PublishRawAsync(r.Channel, body, r.EventKey, dispatch.SignatureHeaders(r.Channel, body), r.Id, type, ct);
                r.PublishedAt = DateTime.UtcNow;
                r.LastError = null;
                Interlocked.Increment(ref Relayed);
                done++;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                r.Attempts++;
                r.LastError = ex.GetType().Name.Length > 200 ? ex.GetType().Name[..200] : ex.GetType().Name;
                Interlocked.Increment(ref Failures);
                if (r.Attempts >= s.OutboxMaxAttempts)
                {
                    r.FailedAt = DateTime.UtcNow;
                    Interlocked.Increment(ref GaveUp);
                    log.LogError("outbox event given up after the maximum number of attempts {Id} {Channel} {Attempts}", r.Id, r.Channel, r.Attempts);
                }
                else r.NextAttemptAt = DateTime.UtcNow.AddMilliseconds(Math.Min(300_000, 2000 * Math.Pow(2, Math.Min(r.Attempts, 8))));
            }
        }
        await db.SaveChangesAsync(ct);
        await tx.CommitAsync(ct);
        return done;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            int n;
            try { n = await RelayOnceAsync(stoppingToken); }
            catch (OperationCanceledException) { return; }
            catch (Exception ex) { log.LogWarning("outbox relay pass failed {Error}", ex.GetType().Name); n = 0; }
            if (n < settings.Dispatch.OutboxBatchSize)
            {
                try { await Task.Delay(settings.Dispatch.OutboxPollMs, stoppingToken); } catch (OperationCanceledException) { return; }
            }
        }
    }
}

/// <summary>A row the relay gave up on (<c>failed_at</c> set), as an operator sees it: never the envelope (it holds the payload).</summary>
public sealed record FailedOutboxEvent(string Id, string Channel, int Attempts, string? LastError, DateTime CreatedAt, DateTime? FailedAt);

/// <summary>What a replay did: <see cref="Replayed"/> rows are pending again; <see cref="Skipped"/> are requested ids that were not failed
/// (unknown, still pending or already published) and were left untouched.</summary>
public sealed record OutboxReplayResult(IReadOnlyList<string> Replayed, IReadOnlyList<string> Skipped);

/// <summary>
/// The operator side of the outbox: list the rows the relay gave up on and replay them once the cause is fixed. A replayed row becomes
/// pending again (attempts 0, error and <c>failed_at</c> cleared, due now) and the relay publishes it as usual, with its original event id
/// (at least once: consumers deduplicate on it). Only failed, unpublished rows are ever touched. The command is
/// <see cref="PsoOutboxCommands.RunPsoOutboxCommandAsync"/>; nothing here is exposed over HTTP.
/// </summary>
public interface IPsoOutboxAdmin
{
    Task<IReadOnlyList<FailedOutboxEvent>> FailedAsync(int limit = 100, CancellationToken ct = default);

    /// <param name="ids">null: every failed row; otherwise only these ids, and only those that are failed and unpublished</param>
    Task<OutboxReplayResult> ReplayFailedAsync(IReadOnlyCollection<string>? ids = null, CancellationToken ct = default);
}

internal sealed class PsoOutboxAdmin<TContext>(TContext db, ILoggerFactory logs) : IPsoOutboxAdmin where TContext : DbContext
{
    public async Task<IReadOnlyList<FailedOutboxEvent>> FailedAsync(int limit = 100, CancellationToken ct = default) =>
        await db.Set<OutboxMessage>().AsNoTracking().Where(x => x.FailedAt != null && x.PublishedAt == null).OrderBy(x => x.FailedAt).Take(limit)
            .Select(x => new FailedOutboxEvent(x.Id, x.Channel, x.Attempts, x.LastError, x.CreatedAt, x.FailedAt)).ToListAsync(ct);

    public async Task<OutboxReplayResult> ReplayFailedAsync(IReadOnlyCollection<string>? ids = null, CancellationToken ct = default)
    {
        var requested = ids?.Distinct(StringComparer.Ordinal).ToList();
        var failed = db.Set<OutboxMessage>().Where(x => x.FailedAt != null && x.PublishedAt == null);
        var found = new List<string>();
        await using (var tx = await db.Database.BeginTransactionAsync(ct))
        {
            if (requested is null) found.AddRange(await failed.Select(x => x.Id).ToListAsync(ct));
            else
                foreach (var chunk in requested.Chunk(500))
                    found.AddRange(await failed.Where(x => chunk.Contains(x.Id)).Select(x => x.Id).ToListAsync(ct));
            var now = DateTime.UtcNow;
            foreach (var chunk in found.Chunk(500))
                await failed.Where(x => chunk.Contains(x.Id)).ExecuteUpdateAsync(u => u
                    .SetProperty(x => x.Attempts, 0).SetProperty(x => x.LastError, (string?)null)
                    .SetProperty(x => x.FailedAt, (DateTime?)null).SetProperty(x => x.NextAttemptAt, now), ct);
            await tx.CommitAsync(ct);
        }
        found.Sort(StringComparer.Ordinal);
        var skipped = requested is null ? [] : requested.Except(found, StringComparer.Ordinal).Order(StringComparer.Ordinal).ToList();
        logs.CreateLogger("Pso.Outbox").LogWarning("outbox events replayed by an operator {Count} {Replayed} {Skipped} {Scope}",
            found.Count, string.Join(",", found), string.Join(",", skipped), requested is null ? "all failed" : "ids");
        return new OutboxReplayResult(found, skipped);
    }
}

/// <summary>
/// The outbox operator command, run with the service's own binary and configuration (database only, no HTTP endpoint). In Program.cs,
/// after <c>var app = builder.Build();</c>: <c>if (await app.RunPsoOutboxCommandAsync(args) is int code) { Environment.ExitCode = code; return; }</c>
/// <code>
/// dotnet Service.dll pso:outbox failed [--limit 100]
/// dotnet Service.dll pso:outbox replay --id &lt;event id&gt; [--id ...]
/// dotnet Service.dll pso:outbox replay --all
/// </code>
/// Exit codes: 0 done, 1 some requested ids were not failed (left untouched), 2 usage.
/// </summary>
public static class PsoOutboxCommands
{
    /// <returns>null when <paramref name="args"/> is not a <c>pso:outbox</c> command (the application runs as usual), else the exit code</returns>
    public static async Task<int?> RunPsoOutboxCommandAsync(this IHost host, string[] args, TextWriter? output = null, CancellationToken ct = default)
    {
        if (args.Length == 0 || args[0] != "pso:outbox") return null;
        var o = output ?? Console.Out;
        const string usage = "usage: pso:outbox failed [--limit N] | pso:outbox replay (--all | --id <event id> [--id ...])";
        await using var scope = host.Services.CreateAsyncScope();
        var admin = scope.ServiceProvider.GetRequiredService<IPsoOutboxAdmin>();
        var action = args.Length > 1 ? args[1] : "";
        var rest = args.Skip(2).ToList();
        if (action == "failed")
        {
            var limit = 100;
            if (rest.Count == 2 && rest[0] == "--limit" && int.TryParse(rest[1], out var l) && l > 0) limit = l;
            else if (rest.Count != 0) { await o.WriteLineAsync(usage); return 2; }
            var rows = await admin.FailedAsync(limit, ct);
            foreach (var r in rows)
                await o.WriteLineAsync($"{r.Id}\t{r.Channel}\tattempts={r.Attempts}\terror={r.LastError ?? "-"}\tfailed_at={r.FailedAt?.ToString("O") ?? "-"}");
            await o.WriteLineAsync($"{rows.Count} failed outbox event(s)");
            return 0;
        }
        if (action != "replay") { await o.WriteLineAsync(usage); return 2; }
        List<string>? ids = null;
        if (rest is ["--all"]) ids = null;
        else if (rest.Count > 0 && rest.Count % 2 == 0 && Enumerable.Range(0, rest.Count / 2).All(i => rest[2 * i] == "--id" && rest[2 * i + 1].Length > 0))
            ids = Enumerable.Range(0, rest.Count / 2).Select(i => rest[2 * i + 1]).ToList();
        else { await o.WriteLineAsync(usage); return 2; }
        var result = await admin.ReplayFailedAsync(ids, ct);
        await o.WriteLineAsync($"replayed {result.Replayed.Count} failed outbox event(s){(result.Replayed.Count > 0 ? ": " + string.Join(", ", result.Replayed) : "")}");
        if (result.Skipped.Count == 0) return 0;
        await o.WriteLineAsync($"not replayed (not failed: unknown, pending or already published): {string.Join(", ", result.Skipped)}");
        return 1;
    }
}

internal sealed class DatabaseCheck<TContext>(IServiceScopeFactory scopes) : IHealthCheck where TContext : DbContext
{
    public async Task<HealthCheckResult> CheckHealthAsync(HealthCheckContext context, CancellationToken ct = default)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<TContext>();
        try { return await db.Database.CanConnectAsync(ct) ? HealthCheckResult.Healthy(db.Database.ProviderName ?? "database") : HealthCheckResult.Unhealthy("cannot connect"); }
        catch (Exception ex) { return HealthCheckResult.Unhealthy(ex.GetType().Name); }
    }
}

public static class PsoEntityFrameworkExtensions
{
    /// <summary>
    /// The PSO database integration of <typeparamref name="TContext"/>: the readiness check, <see cref="IPsoOutbox"/> and, when
    /// PSO_DISPATCH_OUTBOX_ENABLED=true, the relay. Call <c>modelBuilder.AddPsoOutbox()</c> in <c>OnModelCreating</c>.
    /// </summary>
    public static PsoBuilder AddPsoDatabase<TContext>(this PsoBuilder pso) where TContext : DbContext
    {
        pso.Services.AddHealthChecks().AddCheck<DatabaseCheck<TContext>>("database", tags: ["ready"]);
        pso.Services.AddScoped<IPsoOutbox, PsoOutbox<TContext>>();
        pso.Services.AddScoped<IPsoOutboxAdmin, PsoOutboxAdmin<TContext>>();
        if (pso.Settings.Dispatch.Enabled && pso.Settings.Dispatch.OutboxEnabled)
        {
            pso.Services.AddSingleton<OutboxRelay<TContext>>();
            pso.Services.AddHostedService(sp => sp.GetRequiredService<OutboxRelay<TContext>>());
        }
        return pso;
    }
}
