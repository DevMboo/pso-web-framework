using System.Security.Claims;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;

namespace Pso.Testing;

/// <summary>
/// A TEST-ONLY identity provider: its own ES256 key in memory, tokens for test identities, and <see cref="Trust"/>, which gives the
/// service's REAL JWT validation this key as its only signing key (issuer, audience, algorithms, lifetime and scopes are still checked).
/// It refuses to run in a production process.
/// </summary>
public sealed class TestIssuer : IDisposable
{
    private readonly ECDsa _key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    private readonly ECDsaSecurityKey _signing;
    public string Issuer { get; }
    public string Audience { get; }

    public TestIssuer(string issuer = "https://idp.test", string audience = "pso-api")
    {
        var env = $"{Environment.GetEnvironmentVariable("PSO_ENV")} {Environment.GetEnvironmentVariable("ASPNETCORE_ENVIRONMENT")}".ToLowerInvariant();
        if (env.Split(' ').Contains("production") || Environment.GetEnvironmentVariable("PSO_TESTING_FORBIDDEN") == "1")
            throw new InvalidOperationException("TestIssuer is a test utility and refuses to run in a production process (PSO_ENV / ASPNETCORE_ENVIRONMENT = production)");
        Issuer = issuer; Audience = audience;
        _signing = new ECDsaSecurityKey(_key) { KeyId = $"pso-test-{Guid.NewGuid().ToString("N")[..8]}" };
    }

    public string Token(string sub = "tester", IEnumerable<string>? scopes = null, IEnumerable<string>? roles = null, TimeSpan? lifetime = null, IDictionary<string, object>? claims = null)
    {
        var now = DateTime.UtcNow;
        var all = new Dictionary<string, object>(claims ?? new Dictionary<string, object>());
        var s = scopes?.ToArray() ?? [];
        if (s.Length > 0) all["scope"] = string.Join(' ', s);
        var r = roles?.ToArray() ?? [];
        if (r.Length > 0) all["roles"] = r;
        var life = lifetime ?? TimeSpan.FromMinutes(5);
        return new JsonWebTokenHandler { SetDefaultTimesOnTokenCreation = false }.CreateToken(new SecurityTokenDescriptor
        {
            Issuer = Issuer, Audience = Audience, Subject = new ClaimsIdentity([new Claim("sub", sub)]), Claims = all,
            IssuedAt = life < TimeSpan.Zero ? now + life - TimeSpan.FromMinutes(1) : now, NotBefore = life < TimeSpan.Zero ? now + life - TimeSpan.FromMinutes(1) : now.AddSeconds(-1), Expires = now + life,
            SigningCredentials = new SigningCredentials(_signing, SecurityAlgorithms.EcdsaSha256),
        });
    }

    /// <summary>An <c>Authorization</c> header value for the identity.</summary>
    public string Bearer(string sub = "tester", params string[] scopes) => $"Bearer {Token(sub, scopes)}";

    /// <summary>The service's JWT bearer validation trusts this issuer's key and no other (no network, no metadata download).</summary>
    public void Trust(IServiceCollection services)
    {
        var oidc = new OpenIdConnectConfiguration();
        oidc.SigningKeys.Add(_signing);
        services.PostConfigure<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme, o => o.ConfigurationManager = new StaticConfigurationManager<OpenIdConnectConfiguration>(oidc));
    }

    public void Dispose() => _key.Dispose();
}
