using System.Collections.Concurrent;
using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Globalization;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Pso.Observability;

namespace Pso.Http;

/// <summary>
/// Outbound retries and the circuit breaker of one upstream (PSO_UPSTREAM_&lt;NAME&gt;_RETRY_* and _CIRCUIT_*); the same semantics in every
/// PSO runtime. An invalid value is a start-up error naming the variable, never a silent default.
/// </summary>
/// <param name="MaxAttempts">Total attempts including the first (1..5, default 2; 1 disables retries).</param>
/// <param name="BackoffMs">Base delay of the exponential backoff with full jitter (1..60000, default 100).</param>
/// <param name="MaxBackoffMs">Cap of one backoff delay (BackoffMs..60000, default 2000, or BackoffMs when that is larger and the cap is not set).</param>
/// <param name="RetryNonIdempotent">POST/PATCH are retried only when this is true AND the request carries an Idempotency-Key header (default false).</param>
/// <param name="CircuitBreaker">Enables the circuit breaker of this upstream (opt-in, default false).</param>
/// <param name="FailureThreshold">Consecutive failures that open the circuit (1..1000, default 5).</param>
/// <param name="OpenMs">How long the circuit stays open before half-open (100..3600000, default 30000).</param>
/// <param name="HalfOpenProbes">Trial calls allowed at once in half-open; that many consecutive successes close it (1..100, default 1).</param>
public sealed record UpstreamResilience(int MaxAttempts, int BackoffMs, int MaxBackoffMs, bool RetryNonIdempotent, bool CircuitBreaker, int FailureThreshold, int OpenMs, int HalfOpenProbes)
{
    public static readonly UpstreamResilience Default = new(2, 100, 2000, false, false, 5, 30_000, 1);

    /// <summary>The PSO_UPSTREAM_&lt;NAME&gt;_* suffixes of these settings: never upstream names themselves.</summary>
    public static readonly string[] UpstreamSuffixes =
    [
        "_RETRY_MAX_ATTEMPTS", "_RETRY_BACKOFF_MS", "_RETRY_MAX_BACKOFF_MS", "_RETRY_NON_IDEMPOTENT",
        "_CIRCUIT_BREAKER", "_CIRCUIT_FAILURE_THRESHOLD", "_CIRCUIT_OPEN_MS", "_CIRCUIT_HALF_OPEN_PROBES",
    ];

    /// <summary>Reads the settings of the upstream whose variable key is <paramref name="key"/> (ORDERS for PSO_UPSTREAM_ORDERS); problems are added to <paramref name="problems"/>.</summary>
    public static UpstreamResilience Load(string key, Func<string, string> get, List<string> problems)
    {
        var d = Default;
        int Int(string suffix, int def, int min, int max)
        {
            var name = $"PSO_UPSTREAM_{key}{suffix}";
            var raw = get(name).Trim();
            if (raw.Length == 0) return def;
            if (int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var i) && i >= min && i <= max) return i;
            problems.Add($"{name} must be an integer between {min} and {max} (got \"{raw}\")");
            return def;
        }
        bool Bool(string suffix, bool def)
        {
            var name = $"PSO_UPSTREAM_{key}{suffix}";
            var raw = get(name).Trim();
            if (raw.Length == 0) return def;
            if (raw.Equals("true", StringComparison.OrdinalIgnoreCase)) return true;
            if (raw.Equals("false", StringComparison.OrdinalIgnoreCase)) return false;
            problems.Add($"{name} must be true or false (got \"{raw}\")");
            return def;
        }
        var attempts = Int("_RETRY_MAX_ATTEMPTS", d.MaxAttempts, 1, 5);
        var backoff = Int("_RETRY_BACKOFF_MS", d.BackoffMs, 1, 60_000);
        var maxBackoff = Int("_RETRY_MAX_BACKOFF_MS", Math.Max(d.MaxBackoffMs, backoff), backoff, 60_000);
        return new UpstreamResilience(attempts, backoff, maxBackoff, Bool("_RETRY_NON_IDEMPOTENT", d.RetryNonIdempotent), Bool("_CIRCUIT_BREAKER", d.CircuitBreaker),
            Int("_CIRCUIT_FAILURE_THRESHOLD", d.FailureThreshold, 1, 1000), Int("_CIRCUIT_OPEN_MS", d.OpenMs, 100, 3_600_000), Int("_CIRCUIT_HALF_OPEN_PROBES", d.HalfOpenProbes, 1, 100));
    }

    /// <summary>The full-jitter exponential delay before attempt n+1 (n attempts already made): uniform(0, min(MaxBackoff, Backoff * 2^(n-1))).</summary>
    public TimeSpan Backoff(int attemptsMade)
    {
        var cap = Math.Min(MaxBackoffMs, BackoffMs * Math.Pow(2, Math.Max(0, attemptsMade - 1)));
        return TimeSpan.FromMilliseconds(Random.Shared.NextDouble() * cap);
    }
}

/// <summary>The state of one upstream's circuit: "closed", "open" or "half_open", the current run of consecutive failures and how often it opened.</summary>
public sealed record PsoCircuitSnapshot(string Service, string State, int ConsecutiveFailures, long Opens);

/// <summary>
/// The circuit breaker of one upstream (per process, thread-safe): CLOSED -&gt; OPEN after FailureThreshold consecutive failed attempts;
/// OPEN fails every call at once without network I/O; after OpenMs the next call moves it to HALF_OPEN (lazily, no timers), where at most
/// HalfOpenProbes calls run at once; a probe failure re-opens it, HalfOpenProbes consecutive probe successes close it.
/// </summary>
public sealed class PsoCircuitBreaker
{
    private enum S { Closed, Open, HalfOpen }

    /// <summary>A permission to make one attempt; give it back with <see cref="Success"/>, <see cref="Failure"/> or <see cref="Release"/>.</summary>
    public readonly record struct Ticket(bool Probe, long Epoch);

    private readonly object _gate = new();
    private readonly UpstreamResilience _r;
    private readonly ILogger _log;
    private readonly Func<long> _nowMs;
    private S _state = S.Closed;
    private int _failures, _inFlightProbes, _probeSuccesses;
    private long _opens, _openedAt, _epoch;

    public PsoCircuitBreaker(string service, UpstreamResilience settings, ILogger? log = null, Func<long>? nowMs = null)
    {
        Service = service;
        _r = settings;
        _log = log ?? NullLogger.Instance;
        _nowMs = nowMs ?? (() => Stopwatch.GetTimestamp() * 1000 / Stopwatch.Frequency);
    }

    public string Service { get; }

    /// <summary>Asks to make one attempt. False: the circuit is open (or half-open with every probe slot taken); <paramref name="retryIn"/> is the time until half-open.</summary>
    public bool TryAcquire(out Ticket ticket, out TimeSpan retryIn)
    {
        lock (_gate)
        {
            retryIn = TimeSpan.Zero;
            ticket = default;
            if (_state == S.Open)
            {
                var left = _openedAt + _r.OpenMs - _nowMs();
                if (left > 0) { retryIn = TimeSpan.FromMilliseconds(left); return false; }
                _state = S.HalfOpen; _inFlightProbes = 0; _probeSuccesses = 0; _epoch++;
                _log.LogInformation("upstream circuit half-open {Service}", Service);
            }
            if (_state == S.HalfOpen)
            {
                if (_inFlightProbes >= _r.HalfOpenProbes) { retryIn = TimeSpan.FromSeconds(1); return false; }
                _inFlightProbes++;
                ticket = new Ticket(true, _epoch);
                return true;
            }
            ticket = new Ticket(false, _epoch);
            return true;
        }
    }

    /// <summary>The attempt completed with an answer that is not a failure (any status below 500).</summary>
    public void Success(Ticket t)
    {
        lock (_gate)
        {
            if (t.Epoch != _epoch) return; // the state changed since: a stale outcome
            if (_state == S.Closed) { _failures = 0; return; }
            if (_state != S.HalfOpen || !t.Probe) return;
            _inFlightProbes--;
            if (++_probeSuccesses < _r.HalfOpenProbes) return;
            _state = S.Closed; _failures = 0; _epoch++;
            _log.LogInformation("upstream circuit closed {Service}", Service);
        }
    }

    /// <summary>The attempt failed: connection failure, timeout, TLS failure or a 5xx answer.</summary>
    public void Failure(Ticket t)
    {
        lock (_gate)
        {
            if (t.Epoch != _epoch) return;
            if (_state == S.Closed) { if (++_failures >= _r.FailureThreshold) Open(); return; }
            if (_state == S.HalfOpen && t.Probe) { _failures++; Open(); }
        }
    }

    /// <summary>The attempt ended without an outcome to record (cancelled by the caller): its probe slot is given back.</summary>
    public void Release(Ticket t)
    {
        lock (_gate) { if (t.Epoch == _epoch && t.Probe && _state == S.HalfOpen) _inFlightProbes--; }
    }

    private void Open()
    {
        _state = S.Open; _openedAt = _nowMs(); _opens++; _epoch++;
        _log.LogWarning("upstream circuit opened {Service} after {Failures} consecutive failures", Service, _failures);
    }

    public PsoCircuitSnapshot Snapshot()
    {
        lock (_gate) return new PsoCircuitSnapshot(Service, _state switch { S.Open => "open", S.HalfOpen => "half_open", _ => "closed" }, _failures, _opens);
    }
}

/// <summary>
/// The circuit breakers of this process (one per upstream that enables it) and the retry counter. Injectable; exported as the
/// System.Diagnostics.Metrics instruments <c>pso.upstream.circuit.state</c> (0 closed, 1 open, 2 half-open), <c>pso.upstream.circuit.opens</c>,
/// <c>pso.upstream.retries</c> (meter "Pso.Http", tag <c>service</c> = the upstream) and on <c>GET /metrics</c> as
/// <c>pso_upstream_circuit_state</c>, <c>pso_upstream_circuit_opens_total</c> and <c>pso_upstream_retries_total</c> (label <c>upstream</c>).
/// </summary>
public sealed class PsoUpstreamCircuits : IDisposable
{
    public const string MeterName = "Pso.Http";
    private readonly ConcurrentDictionary<string, PsoCircuitBreaker> _breakers = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, long> _retries = new(StringComparer.Ordinal);
    private readonly ILoggerFactory? _logs;
    private readonly Meter _meter = new(MeterName);
    private readonly Counter<long> _retryCounter;

    public PsoUpstreamCircuits(ILoggerFactory? logs = null, PsoMetrics? metrics = null)
    {
        _logs = logs;
        _retryCounter = _meter.CreateCounter<long>("pso.upstream.retries", description: "Outbound attempts retried, per upstream service");
        _meter.CreateObservableGauge("pso.upstream.circuit.state", () => _breakers.Values.Select(b => new Measurement<int>(StateValue(b.Snapshot().State), new KeyValuePair<string, object?>("service", b.Service))),
            description: "Circuit breaker state per upstream service: 0 closed, 1 open, 2 half-open");
        _meter.CreateObservableCounter("pso.upstream.circuit.opens", () => _breakers.Values.Select(b => new Measurement<long>(b.Snapshot().Opens, new KeyValuePair<string, object?>("service", b.Service))),
            description: "Times the circuit of an upstream service opened");
        metrics?.AddGauges(() => _breakers.Values.Select(b => b.Snapshot()).SelectMany(s => new[]
        {
            ("pso_upstream_circuit_state", new[] { ("upstream", s.Service) }, (double)StateValue(s.State)),
            ("pso_upstream_circuit_opens_total", new[] { ("upstream", s.Service) }, (double)s.Opens),
        }).Concat(_retries.Select(x => ("pso_upstream_retries_total", new[] { ("upstream", x.Key) }, (double)x.Value))));
    }

    private static int StateValue(string state) => state switch { "open" => 1, "half_open" => 2, _ => 0 };

    /// <summary>The breaker of an upstream, or null when its circuit breaker is not enabled.</summary>
    public PsoCircuitBreaker? For(Upstream up) => up.Resilience.CircuitBreaker
        ? _breakers.GetOrAdd(up.Name, n => new PsoCircuitBreaker(n, up.Resilience, _logs?.CreateLogger("Pso.Http.CircuitBreaker")))
        : null;

    /// <summary>The state of every circuit created so far (an upstream's breaker exists from its first call).</summary>
    public IReadOnlyList<PsoCircuitSnapshot> Snapshots() => _breakers.Values.Select(b => b.Snapshot()).OrderBy(s => s.Service, StringComparer.Ordinal).ToList();

    /// <summary>The state of one upstream's circuit; null when it has none (not enabled, or not called yet).</summary>
    public PsoCircuitSnapshot? Snapshot(string service) => _breakers.TryGetValue(service, out var b) ? b.Snapshot() : null;

    /// <summary>Retries made so far to an upstream.</summary>
    public long Retries(string service) => _retries.GetValueOrDefault(service);

    internal void CountRetry(string service)
    {
        _retries.AddOrUpdate(service, 1, (_, v) => v + 1);
        _retryCounter.Add(1, new KeyValuePair<string, object?>("service", service));
    }

    public void Dispose() => _meter.Dispose();
}
