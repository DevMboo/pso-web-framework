using System.Text;
using System.Text.Json.Nodes;
using Pso.Dispatch;
using Pso.Json;
using Pso.Observability;
using Pso.Problems;
using Xunit;

namespace Pso.Tests;

/// <summary>The language-neutral contracts of support/fixtures/contracts: C# must reach the verdict TypeScript, Java and Python reach.</summary>
public class ConformanceTests
{
    internal static string Fixtures
    {
        get
        {
            var env = Environment.GetEnvironmentVariable("PSO_FIXTURES");
            if (!string.IsNullOrEmpty(env)) return env;
            var d = new DirectoryInfo(AppContext.BaseDirectory);
            while (d is not null && !Directory.Exists(Path.Combine(d.FullName, "support", "fixtures", "contracts"))) d = d.Parent;
            return Path.Combine(d?.FullName ?? throw new InvalidOperationException("support/fixtures/contracts not found (set PSO_FIXTURES)"), "support", "fixtures", "contracts");
        }
    }

    internal static JsonNode Load(string rel) => JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures, rel)))!;

    [Fact]
    public void Envelopes()
    {
        var f = Load("dispatch/envelopes.json");
        foreach (var c in f["valid"]!.AsArray())
        {
            var canonical = (string)c!["canonical"]!;
            Assert.Empty(Envelope.Problems(c["envelope"]));
            Assert.Equal(canonical, Encoding.UTF8.GetString(Envelope.Parse(Encoding.UTF8.GetBytes(c["envelope"]!.ToJsonString())).Serialize()));
            Assert.Equal(canonical, Encoding.UTF8.GetString(Envelope.Parse(Encoding.UTF8.GetBytes(canonical)).Serialize()));
        }
        foreach (var c in f["invalid"]!.AsArray())
        {
            Assert.NotEmpty(Envelope.Problems(c!["envelope"]));
            Assert.Throws<DispatchException>(() => Envelope.Parse(Encoding.UTF8.GetBytes(c["envelope"]!.ToJsonString())));
        }
        // JavaScript's $ is the end of input: a trailing newline must not pass (it does with .NET's $)
        var bad = JsonNode.Parse(f["valid"]![0]!["envelope"]!.ToJsonString())!.AsObject();
        bad["source"] = "users-service\n";
        Assert.Contains("source is invalid", Envelope.Problems(bad));
    }

    [Fact]
    public void Signatures()
    {
        foreach (var c in Load("dispatch/signatures.json")["cases"]!.AsArray())
        {
            var body = Encoding.UTF8.GetBytes((string)c!["body"]!);
            var key = (string)c["key"]!; var channel = (string)c["channel"]!; var sig = (string)c["signature"]!;
            Assert.Equal(sig, DispatchTrust.Sign(key, channel, body));
            var t = new DispatchTrust(TrustMode.Required, null, new Dictionary<string, string[]> { ["fixture-service"] = [key] });
            Assert.Equal("verified", t.Verify(channel, body, sig, "fixture-service"));
            Assert.Equal("invalid", t.Verify(channel + "x", body, sig, "fixture-service"));
            Assert.Equal("unsigned", t.Verify(channel, body, null, "fixture-service"));
            Assert.Equal("unknown-source", t.Verify(channel, body, sig, "other"));
        }
    }

    [Fact]
    public void EventOwnership()
    {
        var fx = Load("dispatch/producers.json");
        Assert.True(fx["cases"]!.AsArray().Count >= 9);
        foreach (var c in fx["cases"]!.AsArray())
        {
            var d = c!["decl"]!.AsObject();
            var decl = new EventDecl("orders.placed", 1, "orders.events", Publish: d["publish"] is null || (bool)d["publish"]!, From: (string?)d["from"]);
            Assert.True((bool)c["allowed"]! == DispatchTrust.ProducerAllowed((string)c["self"]!, decl, (string)c["source"]!), (string)c["name"]!);
        }
        foreach (var c in fx["invalidDeclarations"]!.AsArray())
            Assert.Contains(EventRegistry.Problems(new JsonArray(c!["event"]!.DeepClone())), p => p.Contains("from "));
        Assert.Empty(EventRegistry.Problems(JsonNode.Parse("""[{"name":"orders.placed","version":1,"channel":"orders.events","publish":false,"from":"orders"}]""")!.AsArray()));
    }

    [Fact]
    public void SchemaCases()
    {
        var f = Load("dispatch/schema-cases.json");
        var schema = f["schema"]!.AsObject();
        Assert.Empty(Schema.SchemaProblems(schema));
        foreach (var c in f["cases"]!.AsArray())
            Assert.True((Schema.Validate(schema, c!["value"]).Count == 0) == (bool)c["valid"]!, c["value"]?.ToJsonString());
    }

    [Fact]
    public void ProblemCatalogMatchesTheContract()
    {
        var f = Load("problem/catalog.json");
        var expected = f["kinds"]!.AsArray().Select(k => new ProblemKind((string)k!["legacy"]!, (int)k["status"]!, (string)k["code"]!, (string)k["slug"]!, (string)k["title"]!, (string)k["detail"]!)).ToList();
        Assert.Equal(expected, ProblemCatalog.Kinds);
        var b = ProblemCatalog.Body("not_found", "abcd1234", "/billing/x?q=1");
        Assert.Equal(["type", "title", "status", "detail", "instance", "code", "correlationId", "error"], b.Select(kv => kv.Key).ToArray());
        Assert.Equal("/billing/x", (string)b["instance"]!);
    }

    [Fact]
    public void CorrelationAndAuthorization()
    {
        var f = Load("conformance/http.json");
        foreach (var c in f["correlation"]!["cases"]!.AsArray())
        {
            var incoming = (string?)c!["incoming"];
            Assert.Equal((bool)c["propagated"]!, Correlation.Accept(incoming) == incoming);
        }
    }

    [Fact]
    public void RateLimitContract()
    {
        var f = Load("ratelimit/contract.json");
        foreach (var c in f["bucket"]!.AsArray())
        {
            var now = 0.0;
            var b = new TokenBuckets(clock: () => now);
            var p = c!["policy"]!;
            foreach (var st in c["steps"]!.AsArray())
            {
                now = (double)st!["t"]!;
                var d = b.Check((string)st["key"]!, (int)p["limit"]!, (int)p["windowSeconds"]!, (int)p["burst"]!);
                Assert.Equal((bool)st["allowed"]!, d.Allowed);
                if (st["remaining"] is JsonNode r) Assert.Equal((long)r, d.Remaining);
                if (st["retryAfter"] is JsonNode ra) Assert.Equal((long)ra, d.RetryAfter);
            }
        }
        var ca = f["clientAddress"]!;
        foreach (var c in ca["cases"]!.AsArray())
        {
            var proxies = c!["trusted"] is JsonNode t && !(bool)t ? [] : ca["trustedProxies"]!.AsArray().Select(x => (string)x!).ToArray();
            Assert.Equal((string)c["expect"]!, TokenBuckets.ClientAddress((string)c["peer"]!, c["xff"]!.AsArray().Select(x => (string)x!), proxies));
        }
    }

    [Fact]
    public void CanonicalNumbersAndStringsFollowEcmaScript()
    {
        var cases = new (double V, string S)[] { (0, "0"), (1.5, "1.5"), (0.1, "0.1"), (1e-7, "1e-7"), (0.000001, "0.000001"), (1e21, "1e+21"), (1e20, "100000000000000000000"),
            (123456789012345680000.0, "123456789012345680000"), (1.7976931348623157e308, "1.7976931348623157e+308"), (5e-324, "5e-324"), (-12.34, "-12.34"), (1.5e16, "15000000000000000"), (1.23e-18, "1.23e-18") };
        foreach (var (v, s) in cases) Assert.Equal(s, Canonical.FormatNumber(v));
        var o = new JsonObject { ["b"] = 1, ["a"] = "x\u2028\"\\\n\u0001é😀", ["😀"] = 1, ["￿"] = 2 };
        Assert.Equal("{\"a\":\"x\u2028\\\"\\\\\\n\\u0001é😀\",\"b\":1,\"😀\":1,\"￿\":2}", Canonical.Serialize(o, sortKeys: true));
    }

    [Fact]
    public void Redaction()
    {
        var jwt = (string)Load("jwt/cases.json")["cases"]![0]!["token"]!;
        var o = Observability.Redaction.Apply($"token {jwt} Authorization: Bearer abcdefghijk postgres://u:pw@db/x password=hunter2 api_key=k1");
        Assert.DoesNotContain(jwt, o); Assert.DoesNotContain("abcdefghijk", o); Assert.DoesNotContain("pw@", o); Assert.DoesNotContain("hunter2", o); Assert.DoesNotContain("=k1", o);
    }
}
