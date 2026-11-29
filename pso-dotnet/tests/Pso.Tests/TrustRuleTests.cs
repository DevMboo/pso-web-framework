using Xunit;

namespace Pso.Tests;

/// <summary>Production refuses an unauthenticated Dispatch, as the Node and Spring runtimes do.</summary>
public sealed class TrustRuleTests
{
    private const string Rule = "production requires publisher authentication";

    private static string Problems(Dictionary<string, string> extra)
    {
        var env = new Dictionary<string, string> { ["PSO_SERVICE_NAME"] = "billing", ["PSO_ENV"] = "production", ["PSO_DISPATCH_ENABLED"] = "true", ["PSO_DISPATCH_PROVIDER"] = "redis", ["PSO_DISPATCH_REDIS_URL"] = "redis://redis:6379" };
        foreach (var (k, v) in extra) env[k] = v;
        try { PsoSettings.FromEnvironment(env); return ""; }
        catch (PsoConfigurationException e) { return e.Message; }
    }

    [Fact]
    public void ModeOffIsRefusedInProductionUnlessDeclared()
    {
        Assert.Contains(Rule, Problems(new()));
        Assert.DoesNotContain(Rule, Problems(new() { ["PSO_DISPATCH_ALLOW_UNAUTHENTICATED"] = "true" }));
        Assert.DoesNotContain(Rule, Problems(new() { ["PSO_DISPATCH_TRUST_MODE"] = "required", ["PSO_DISPATCH_SIGNING_KEY"] = new string('k', 40) }));
        Assert.DoesNotContain(Rule, Problems(new() { ["PSO_ENV"] = "development" }));
    }
}
