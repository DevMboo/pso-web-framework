using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;
using Pso.Testing;
using Xunit;

namespace Pso.Tests;

/// <summary>Pso.Testing, tested with real failures: what a failing assertion carries, and what the issuer signs.</summary>
public sealed class TestingKitTests
{
    private static JsonObject PayloadOf(Exception e)
    {
        var m = Regex.Match(e.Message, @"PSO-DIFF:\s*([A-Za-z0-9_-]+)");
        Assert.True(m.Success, e.Message);
        var s = m.Groups[1].Value.Replace('-', '+').Replace('_', '/');
        return JsonNode.Parse(Encoding.UTF8.GetString(Convert.FromBase64String(s + new string('=', (4 - s.Length % 4) % 4))))!.AsObject();
    }

    [Fact]
    public void EquivalentListsEveryDifferingPathWithTypes()
    {
        var e = Assert.Throws<PsoAssertionException>(() => PsoAssert.Equivalent(new { status = "ACTIVE", stock = 100, tags = new[] { "a", "b" } }, new { status = "INACTIVE", stock = 80, tags = new[] { "a" } }));
        var byPath = PayloadOf(e)["differences"]!.AsArray().ToDictionary(d => d!["path"]!.GetValue<string>(), d => (d!["expected"]?.GetValue<string>(), d["actual"]?.GetValue<string>()));
        Assert.Equal(new Dictionary<string, (string?, string?)> { ["$.status"] = ("\"ACTIVE\"", "\"INACTIVE\""), ["$.stock"] = ("100", "80"), ["$.tags[1]"] = ("\"b\"", null) }, byPath);
    }

    [Fact]
    public void SecretsAreNeverShownAndTypeChangesAreReported()
    {
        var d = Diff.Values(new { price = "10.00", password = "s3cret-A" }, new { price = 10, password = "s3cret-B" });
        Assert.Equal(["type", "changed"], d.Select(x => x.Kind));
        Assert.DoesNotContain("s3cret", string.Join(",", d.Select(x => $"{x.Expected}{x.Actual}")));
        Assert.Equal("Authorization: Bearer [redacted]", Diff.Redact("Authorization: Bearer abcdefghijklmnop"));
    }

    [Fact]
    public void ThrowsDistinguishesNoExceptionFromTheWrongOne()
    {
        Assert.Contains("no exception was thrown", Assert.Throws<PsoAssertionException>(() => PsoAssert.Throws<KeyNotFoundException>(() => { })).Message);
        Assert.Contains("another exception", Assert.Throws<PsoAssertionException>(() => PsoAssert.Throws<KeyNotFoundException>(() => throw new InvalidOperationException("boom"))).Message);
        Assert.IsType<KeyNotFoundException>(PsoAssert.Throws<KeyNotFoundException>(() => throw new KeyNotFoundException("sku")));
    }

    [Fact]
    public void MatchesComparesOnlyTheExpectedProperties()
    {
        PsoAssert.Matches(new { name = "Desk" }, new { id = 1, name = "Desk", extra = true });
        Assert.Throws<PsoAssertionException>(() => PsoAssert.Matches(new { name = "Desk" }, new { id = 1, name = "Chair" }));
    }

    [Fact]
    public async Task TheIssuerSignsEs256TokensItsTrustedKeyValidates()
    {
        using var issuer = new TestIssuer("https://idp.test", "pso-api");
        var token = issuer.Token("ana", ["products:read"], ["admin"]);
        var jwt = new JsonWebToken(token);
        Assert.Equal(("ES256", "ana", "products:read"), (jwt.Alg, jwt.Subject, jwt.GetClaim("scope").Value));
        var expired = new JsonWebToken(issuer.Token("ana", lifetime: TimeSpan.FromMinutes(-10)));
        Assert.True(expired.ValidTo < DateTime.UtcNow);
        await Task.CompletedTask;
    }

    [Fact]
    public void TheIssuerRefusesAProductionProcess()
    {
        Environment.SetEnvironmentVariable("PSO_TESTING_FORBIDDEN", "1");
        try { Assert.Contains("refuses to run in a production process", Assert.Throws<InvalidOperationException>(() => new TestIssuer()).Message); }
        finally { Environment.SetEnvironmentVariable("PSO_TESTING_FORBIDDEN", null); }
    }
}
