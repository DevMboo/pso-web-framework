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
        if (pso.Settings.Dispatch.Enabled && pso.Settings.Dispatch.OutboxEnabled)
        {
            pso.Services.AddSingleton<OutboxRelay<TContext>>();
            pso.Services.AddHostedService(sp => sp.GetRequiredService<OutboxRelay<TContext>>());
        }
        return pso;
    }
}
