using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Pso.Dispatch;

/// <summary>off | permissive | required (the same modes as every other runtime).</summary>
public enum TrustMode { Off, Permissive, Required }

/// <summary>
/// Publisher authentication: <c>x-pso-signature: v1=base64url(HMAC-SHA256(key, channel + "\n" + exact envelope bytes))</c>. The consumer
/// looks the key up by the source the envelope CLAIMS, so a service holding only its own key cannot sign for another one.
/// </summary>
public sealed record DispatchTrust(TrustMode Mode, string? SigningKey, IReadOnlyDictionary<string, string[]> Keys)
{
    public const string Header = "x-pso-signature";
    public const int MinKeyLength = 32;
    public static readonly DispatchTrust None = new(TrustMode.Off, null, new Dictionary<string, string[]>());
    private static readonly Regex Service = new("^[a-z][a-z0-9]*(-[a-z0-9]+)*\\z", RegexOptions.CultureInvariant);

    private static byte[] Mac(string key, string channel, ReadOnlySpan<byte> body)
    {
        var head = Encoding.UTF8.GetBytes(channel + "\n");
        var data = new byte[head.Length + body.Length];
        head.CopyTo(data, 0);
        body.CopyTo(data.AsSpan(head.Length));
        return HMACSHA256.HashData(Encoding.UTF8.GetBytes(key), data);
    }

    public static string Sign(string key, string channel, ReadOnlySpan<byte> body) => "v1=" + Base64Url(Mac(key, channel, body));

    /// <summary>verified | unsigned | unknown-source | invalid</summary>
    public string Verify(string channel, ReadOnlySpan<byte> body, string? header, string claimedSource)
    {
        if (string.IsNullOrEmpty(header)) return "unsigned";
        if (!Keys.TryGetValue(claimedSource, out var keys) || keys.Length == 0) return "unknown-source";
        if (!header.StartsWith("v1=", StringComparison.Ordinal) || header.Length > 200) return "invalid";
        byte[] got;
        try { got = FromBase64Url(header[3..]); } catch (FormatException) { return "invalid"; }
        if (got.Length != 32) return "invalid";
        foreach (var k in keys) if (CryptographicOperations.FixedTimeEquals(Mac(k, channel, body), got)) return "verified";
        return "invalid";
    }

    public static bool IsServiceName(string s) => s.Length <= 100 && System.Text.RegularExpressions.Regex.IsMatch(s, "^[a-z][a-z0-9]*(-[a-z0-9]+)*$");

    /// <summary>
    /// May the service named by an envelope publish this event type? A signature proves WHO sent a message, not that the sender owns the
    /// event: the declaration names its publisher (From): only that service; the envelope names this service itself: only an event it
    /// publishes; otherwise any service whose signature verifies. Identical in every runtime (support/fixtures/contracts/dispatch/producers.json).
    /// </summary>
    public static bool ProducerAllowed(string self, EventDecl decl, string claimedSource) =>
        decl.From is not null ? decl.From == claimedSource : claimedSource != self || decl.Publish;

    private static string Base64Url(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static byte[] FromBase64Url(string s)
    {
        var t = s.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(t + new string('=', (4 - t.Length % 4) % 4));
    }

    /// <summary>PSO_DISPATCH_SIGNING_KEY and PSO_DISPATCH_TRUST_KEY_&lt;SERVICE&gt; (comma separated while rotating).</summary>
    public static DispatchTrust Load(IReadOnlyDictionary<string, string> env, string ownSource, TrustMode mode, List<string> problems)
    {
        var keys = new Dictionary<string, List<string>>();
        void Add(string source, IEnumerable<string> values, string variable)
        {
            var list = values.ToList();
            if (list.Any(k => k.Length < MinKeyLength)) { problems.Add($"{variable} must be at least {MinKeyLength} characters (use a random value, for example 32 bytes in base64)"); return; }
            if (!keys.TryGetValue(source, out var l)) keys[source] = l = [];
            l.AddRange(list);
        }
        env.TryGetValue("PSO_DISPATCH_SIGNING_KEY", out var rawSigning);
        var signing = string.IsNullOrWhiteSpace(rawSigning) ? null : rawSigning.Trim();
        if (signing is not null) Add(ownSource, [signing], "PSO_DISPATCH_SIGNING_KEY");
        foreach (var (name, value) in env)
        {
            if (!name.StartsWith("PSO_DISPATCH_TRUST_KEY_", StringComparison.Ordinal) || string.IsNullOrEmpty(value)) continue;
            var source = name["PSO_DISPATCH_TRUST_KEY_".Length..].ToLowerInvariant().Replace('_', '-');
            if (!Service.IsMatch(source)) { problems.Add($"{name} does not name a service (PSO_DISPATCH_TRUST_KEY_<SERVICE>)"); continue; }
            Add(source, value.Split(',').Select(x => x.Trim()).Where(x => x.Length > 0), name);
        }
        return new DispatchTrust(mode, signing is not null && signing.Length >= MinKeyLength ? signing : null, keys.ToDictionary(kv => kv.Key, kv => kv.Value.ToArray()));
    }
}
