using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.Server.Kestrel.Https;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Pso.Dispatch;
using Pso.Http;
using Pso.Observability;
using Pso.Problems;
using Pso.Security;

namespace Pso;

/// <summary>Creates the transport of the provider the workspace selected (registered by Pso.Dispatch.Redis / .RabbitMQ / .Kafka).</summary>
public interface IDispatchProvider
{
    string Name { get; }
    IDispatchAdapter CreateAdapter(PsoSettings settings, IServiceProvider services);
    IIdempotencyStore? CreateIdempotencyStore(PsoSettings settings, IServiceProvider services) => null;
}

/// <summary>Fluent PSO options of the application (Dispatch provider, handlers, events directory).</summary>
public sealed class PsoBuilder(IServiceCollection services, PsoSettings settings)
{
    public IServiceCollection Services { get; } = services;
    public PsoSettings Settings { get; } = settings;
    internal List<Action<DispatchRuntime, IServiceProvider>> HandlerRegistrations { get; } = [];
    public string EventsDirectory { get; set; } = Path.Combine(AppContext.BaseDirectory, "dispatch");

    public PsoBuilder AddDispatchProvider(IDispatchProvider provider)
    {
        Services.AddSingleton(provider);
        return this;
    }

    /// <summary>A Dispatch consumer: <c>pso.AddHandler&lt;OrderPlacedHandler, OrderPlaced&gt;("orders.placed")</c>. It runs while the application runs.</summary>
    public PsoBuilder AddHandler<THandler, TPayload>(string eventType, string? group = null, int? concurrency = null, bool requireVerified = false) where THandler : class, IDispatchHandler<TPayload>
    {
        Services.AddScoped<THandler>();
        HandlerRegistrations.Add((rt, _) => rt.Register(new HandlerRegistration(eventType, group ?? Settings.Service, concurrency ?? Settings.Dispatch.Concurrency, requireVerified, typeof(THandler).Name,
            async (sp, payload, ctx, ct) =>
            {
                await using var scope = sp.CreateAsyncScope();
                var h = scope.ServiceProvider.GetRequiredService<THandler>();
                var typed = payload is null ? default : payload.Deserialize<TPayload>(DispatchRuntime.PayloadJson);
                await h.HandleAsync(typed!, ctx, ct);
            })));
        return this;
    }
}

public static class PsoExtensions
{
    /// <summary>
    /// Adds the PSO capabilities to the application, configured from the PSO environment: Kestrel TLS / mutual TLS from the PSO certificate
    /// files, JWT bearer validation and deny-by-default authorization, RFC 9457 problems for every error (including invalid models of
    /// [ApiController] controllers), the redacted JSON console log, rate limiting, service discovery clients, health checks, graceful
    /// shutdown and, when enabled, PSO Dispatch running as a hosted service.
    /// </summary>
    public static PsoBuilder AddPso(this WebApplicationBuilder b, PsoSettings? settings = null)
    {
        var s = settings ?? PsoSettings.FromEnvironment(defaultService: b.Environment.ApplicationName.ToLowerInvariant().Replace('.', '-'));
        var services = b.Services;
        services.AddSingleton(Options.Create(s));
        services.AddSingleton(s);
        var pso = new PsoBuilder(services, s);
        services.AddSingleton(pso);
        services.AddSingleton<Pso.Channels.IPsoChannels, Pso.Channels.PsoChannelPublisher>();

        b.WebHost.ConfigureKestrel(k =>
        {
            k.AddServerHeader = false;
            k.Limits.MaxRequestBodySize = s.MaxBodyBytes;
            k.ListenAnyIP(s.Port, l => { if (s.Tls.Enabled) l.UseHttps(HttpsOptions(s.Tls)); });
        });
        services.Configure<HostOptions>(o => o.ShutdownTimeout = TimeSpan.FromSeconds(30));

        if (s.LogFormat == "json")
        {
            b.Logging.ClearProviders();
            b.Logging.AddConsole(o => o.FormatterName = "pso").AddConsoleFormatter<PsoJsonFormatter, Microsoft.Extensions.Logging.Console.ConsoleFormatterOptions>();
        }
        b.Logging.SetMinimumLevel(s.LogLevel switch { "debug" => LogLevel.Debug, "warning" => LogLevel.Warning, "error" => LogLevel.Error, _ => LogLevel.Information });

        services.AddPsoSecurity(s);
        services.AddExceptionHandler<PsoExceptionHandler>();
        services.AddPsoTracing(s);
        services.PostConfigure<ApiBehaviorOptions>(o => o.InvalidModelStateResponseFactory = PsoProblemWriter.InvalidModel); // after MVC's own setup
        services.AddSingleton(new TokenBuckets());
        services.AddSingleton<PsoMetrics>();
        services.AddSingleton<PsoLifecycle>();
        PsoServiceClient.Register(services, s);
        PsoServiceTokens.Register(services, s); // service credentials of the outbound calls (PSO_OAUTH_*, PSO_UPSTREAM_<NAME>_AUTH)
        services.AddHealthChecks().AddCheck<DrainingCheck>("lifecycle", tags: ["ready"]);
        if (s.CorsOrigins.Length > 0)
            services.AddCors(o => o.AddDefaultPolicy(p => p.WithOrigins(s.CorsOrigins).WithMethods("GET", "POST", "PUT", "PATCH", "DELETE").WithHeaders("Authorization", "Content-Type", "X-Correlation-ID")));

        if (s.Dispatch.Enabled)
        {
            services.AddSingleton(sp =>
            {
                var providers = sp.GetServices<IDispatchProvider>().ToList();
                var name = s.Dispatch.Provider;
                IDispatchAdapter adapter;
                IIdempotencyStore? store = null;
                if (name == "memory") adapter = new MemoryAdapter();
                else
                {
                    var p = providers.FirstOrDefault(x => x.Name == name) ?? throw new PsoConfigurationException([$"PSO_DISPATCH_PROVIDER={name} but the provider package is not registered: add the Pso.Dispatch.{(name == "rabbitmq" ? "RabbitMQ" : char.ToUpperInvariant(name[0]) + name[1..])} package and call its Add...Dispatch() on the PSO builder"], "PSO_DISPATCH_PROVIDER");
                    adapter = p.CreateAdapter(s, sp);
                    store = s.Dispatch.IdempotencyStore == "redis" ? providers.Select(x => x.CreateIdempotencyStore(s, sp)).FirstOrDefault(x => x is not null) : null;
                }
                if (s.Dispatch.IdempotencyStore == "redis" && store is null) throw new PsoConfigurationException(["PSO_DISPATCH_IDEMPOTENCY_STORE=redis needs the Pso.Dispatch.Redis package (AddRedisIdempotency())"], "PSO_DISPATCH_IDEMPOTENCY");
                var rt = new DispatchRuntime(s, adapter, EventRegistry.FromDirectory(pso.EventsDirectory), store ?? sp.GetService<IIdempotencyStore>() ?? new MemoryIdempotencyStore(), sp.GetRequiredService<ILogger<DispatchRuntime>>()) { Services = sp };
                foreach (var r in pso.HandlerRegistrations) r(rt, sp);
                return rt;
            });
            services.AddSingleton<IPsoDispatch>(sp => sp.GetRequiredService<DispatchRuntime>());
            services.AddHostedService<DispatchHostedService>();
            services.AddPsoDispatchBacklog(s); // after Dispatch: consumer lag and dead-letter depth (Dispatch/Backlog.cs)
            services.AddHealthChecks().AddCheck<DispatchCheck>("dispatch", tags: ["ready"]);
        }
        return pso;
    }

    private static HttpsConnectionAdapterOptions HttpsOptions(TlsSettings t)
    {
        using var pem = X509Certificate2.CreateFromPemFile(t.CertFile!, t.KeyFile!);
        // a PKCS#12 round trip gives a persisted key, which SslStream needs on every platform
        var cert = X509CertificateLoader.LoadPkcs12(pem.Export(X509ContentType.Pkcs12), null);
        var o = new HttpsConnectionAdapterOptions { ServerCertificate = cert, SslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13 };
        if (t.ClientCaFile is not null)
        {
            var anchors = new X509Certificate2Collection();
            anchors.ImportFromPemFile(t.ClientCaFile);
            o.ClientCertificateMode = t.RequireClientCertificate ? ClientCertificateMode.RequireCertificate : ClientCertificateMode.AllowCertificate;
            o.ClientCertificateValidation = (c, _, _) =>
            {
                using var chain = new X509Chain();
                chain.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
                chain.ChainPolicy.CustomTrustStore.AddRange(anchors);
                chain.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
                chain.ChainPolicy.ApplicationPolicy.Add(new System.Security.Cryptography.Oid("1.3.6.1.5.5.7.3.2")); // clientAuth
                return chain.Build(c);
            };
        }
        return o;
    }

    /// <summary>
    /// The PSO pipeline (first), problems for errors and bare status codes, authentication and authorization, and the probes
    /// <c>/health/live</c>, <c>/health/ready</c>, <c>/metrics</c> (public, outside the service prefix).
    /// </summary>
    public static WebApplication UsePso(this WebApplication app)
    {
        var s = app.Services.GetRequiredService<PsoSettings>();
        var lifecycle = app.Services.GetRequiredService<PsoLifecycle>();
        app.Lifetime.ApplicationStopping.Register(() => lifecycle.Draining = true);
        app.UseMiddleware<PsoMiddleware>();
        // the PSO IExceptionHandler answers first; this fallback only runs if a handler declined the exception
        app.UseExceptionHandler(new ExceptionHandlerOptions { ExceptionHandler = ctx => PsoProblemWriter.WriteAsync(ctx, "internal_error") });
        app.UseStatusCodePages(ctx => ctx.HttpContext.Response.HasStarted || ctx.HttpContext.Response.ContentLength > 0 ? Task.CompletedTask
            : PsoProblemWriter.WriteAsync(ctx.HttpContext, ProblemCatalog.KindForStatus(ctx.HttpContext.Response.StatusCode), statusIfUnknown: ctx.HttpContext.Response.StatusCode));
        if (s.CorsOrigins.Length > 0) app.UseCors();
        app.UseAuthentication();
        app.UseAuthorization();
        app.MapHealthChecks("/health/live", new HealthCheckOptions { Predicate = _ => false, ResponseWriter = WriteHealth }).AllowAnonymous();
        app.MapHealthChecks("/health/ready", new HealthCheckOptions { Predicate = c => c.Tags.Contains("ready"), ResponseWriter = WriteHealth }).AllowAnonymous();
        app.MapGet("/metrics", (PsoMetrics m) => Results.Text(m.Render(), "text/plain; version=0.0.4")).AllowAnonymous().ExcludeFromDescription();
        return app;
    }

    /// <summary>The endpoints of the service, under its prefix (PSO_SERVICE_PREFIX): <c>app.MapPsoGroup().MapControllers()</c>.</summary>
    public static RouteGroupBuilder MapPsoGroup(this IEndpointRouteBuilder app)
    {
        var s = app.ServiceProvider.GetRequiredService<PsoSettings>();
        return app.MapGroup(s.Prefix.Length == 0 ? "/" : s.Prefix);
    }

    private static Task WriteHealth(HttpContext http, HealthReport r)
    {
        http.Response.ContentType = "application/json";
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("status", r.Status == HealthStatus.Healthy ? "UP" : "DOWN");
            if (r.Entries.Count > 0)
            {
                w.WriteStartObject("checks");
                foreach (var (k, v) in r.Entries.OrderBy(x => x.Key, StringComparer.Ordinal))
                {
                    w.WriteStartObject(k);
                    w.WriteString("status", v.Status == HealthStatus.Healthy ? "UP" : "DOWN");
                    w.WriteString("detail", v.Description ?? v.Exception?.GetType().Name ?? "");
                    w.WriteEndObject();
                }
                w.WriteEndObject();
            }
            w.WriteEndObject();
        }
        http.Response.StatusCode = r.Status == HealthStatus.Healthy ? 200 : 503;
        return http.Response.Body.WriteAsync(ms.ToArray()).AsTask();
    }
}

internal sealed class DrainingCheck(PsoLifecycle lifecycle) : IHealthCheck
{
    public Task<HealthCheckResult> CheckHealthAsync(HealthCheckContext context, CancellationToken ct = default) =>
        Task.FromResult(lifecycle.Draining ? HealthCheckResult.Unhealthy("draining") : HealthCheckResult.Healthy("serving"));
}

internal sealed class DispatchCheck(DispatchRuntime rt) : IHealthCheck
{
    public async Task<HealthCheckResult> CheckHealthAsync(HealthCheckContext context, CancellationToken ct = default)
    {
        var h = await rt.Adapter.HealthAsync(ct);
        return h.Up ? HealthCheckResult.Healthy($"{rt.Adapter.Provider}: {h.Detail}") : HealthCheckResult.Unhealthy($"{rt.Adapter.Provider}: {h.Detail}");
    }
}

/// <summary>Starts Dispatch with the application and stops it gracefully (in-flight handlers finish within the shutdown timeout).</summary>
internal sealed class DispatchHostedService(DispatchRuntime rt, PsoMetrics metrics, ILogger<DispatchHostedService> log) : IHostedService
{
    public async Task StartAsync(CancellationToken ct)
    {
        await rt.StartAsync(consume: true, ct);
        metrics.Extra = () => new Dictionary<string, double>
        {
            ["pso_dispatch_published_total"] = rt.Metrics.Published, ["pso_dispatch_consumed_total"] = rt.Metrics.Consumed, ["pso_dispatch_failed_total"] = rt.Metrics.Failed,
            ["pso_dispatch_dead_lettered_total"] = rt.Metrics.DeadLettered, ["pso_dispatch_duplicates_total"] = rt.Metrics.Duplicates, ["pso_dispatch_untrusted_total"] = rt.Metrics.Untrusted,
        };
        log.LogInformation("dispatch started {Provider} {Consumers}", rt.Adapter.Provider, string.Join(",", rt.Consumers.Select(c => c.Type)));
    }

    public Task StopAsync(CancellationToken ct) => rt.StopAsync();
}
