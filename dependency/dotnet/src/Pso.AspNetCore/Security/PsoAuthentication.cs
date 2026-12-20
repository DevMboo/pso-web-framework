using System.Security.Claims;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;
using Pso.Problems;

namespace Pso.Security;

/// <summary>The claim types PSO adds after validating a token (the union of <c>scope</c> and <c>scp</c>; the roles of the roles claim).</summary>
public static class PsoClaims
{
    public const string Scope = "pso:scope";
    public const string Role = "pso:role";
    private static readonly Regex NameOk = new("^[A-Za-z0-9:._/-]{1,100}\\z", RegexOptions.CultureInvariant);

    public static IEnumerable<string> Words(string raw)
    {
        var t = raw.Trim();
        if (t.StartsWith('['))
        {
            List<string> list;
            try { list = JsonSerializer.Deserialize<List<JsonElement>>(t)?.Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList() ?? []; }
            catch (JsonException) { list = []; }
            return list;
        }
        return t.Split([' ', ','], StringSplitOptions.RemoveEmptyEntries);
    }

    /// <summary>Roles at a dotted claim path (<c>roles</c>, <c>realm_access.roles</c>): a list or a space / comma separated string.</summary>
    public static IEnumerable<string> RolesOf(ClaimsPrincipal p, string path)
    {
        var parts = path.Split('.');
        var top = p.FindAll(parts[0]).Select(c => c.Value).ToList();
        if (parts.Length == 1) return top.SelectMany(Words).Where(r => NameOk.IsMatch(r));
        var json = top.FirstOrDefault();
        if (json is null) return [];
        try
        {
            using var doc = JsonDocument.Parse(json);
            var cur = doc.RootElement;
            foreach (var part in parts.Skip(1))
            {
                if (cur.ValueKind != JsonValueKind.Object || !cur.TryGetProperty(part, out cur)) return [];
            }
            var outList = cur.ValueKind == JsonValueKind.Array ? cur.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList()
                : cur.ValueKind == JsonValueKind.String ? Words(cur.GetString()!).ToList() : [];
            return outList.Where(r => NameOk.IsMatch(r));
        }
        catch (JsonException) { return []; }
    }
}

/// <summary>All listed scopes are required (roles, when listed, use the native <c>Roles</c>: one of them is enough).</summary>
public sealed class ScopesRequirement(string[] scopes) : IAuthorizationRequirement
{
    public string[] Scopes { get; } = scopes;
}

internal sealed class ScopesHandler : AuthorizationHandler<ScopesRequirement>
{
    protected override Task HandleRequirementAsync(AuthorizationHandlerContext context, ScopesRequirement requirement)
    {
        var have = context.User.FindAll(PsoClaims.Scope).Select(c => c.Value).ToHashSet(StringComparer.Ordinal);
        if (context.User.Identity?.IsAuthenticated == true && requirement.Scopes.All(have.Contains)) context.Succeed(requirement);
        return Task.CompletedTask;
    }
}

/// <summary><c>[RequireScopes("products:write")]</c> on a controller or action (or <c>.RequireScopes(...)</c> on a minimal API endpoint).</summary>
[AttributeUsage(AttributeTargets.Class | AttributeTargets.Method, AllowMultiple = true)]
public sealed class RequireScopesAttribute(params string[] scopes) : AuthorizeAttribute, IAuthorizationRequirementData
{
    public string[] Scopes { get; } = scopes;
    public IEnumerable<IAuthorizationRequirement> GetRequirements() => [new ScopesRequirement(Scopes)];
}

public static class PsoAuthenticationExtensions
{
    public static TBuilder RequireScopes<TBuilder>(this TBuilder b, params string[] scopes) where TBuilder : IEndpointConventionBuilder =>
        b.RequireAuthorization(new AuthorizationPolicyBuilder().RequireAuthenticatedUser().AddRequirements(new ScopesRequirement(scopes)).Build());

    /// <summary>
    /// JWT bearer validation with the PSO rules (asymmetric algorithms only, exact issuer, audience, exp required, non-empty sub, bounded
    /// clock skew, keys from the JWKS endpoint under the access policy) and deny-by-default authorization: every endpoint needs an
    /// authenticated caller unless it is marked <c>[AllowAnonymous]</c>. Without configuration every token is refused.
    /// </summary>
    internal static void AddPsoSecurity(this IServiceCollection services, PsoSettings s)
    {
        var jwt = s.Jwt;
        services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme).AddJwtBearer(o =>
        {
            o.MapInboundClaims = false;
            o.RequireHttpsMetadata = false; // the JWKS URI is validated by the PSO settings (https, or http on loopback in development)
            o.TokenValidationParameters = new TokenValidationParameters
            {
                ValidateIssuer = true, ValidIssuer = jwt.Issuer.Length > 0 ? jwt.Issuer : "urn:pso:not-configured",
                IssuerValidator = (issuer, _, p) => string.Equals(issuer, p.ValidIssuer, StringComparison.Ordinal) ? issuer : throw new SecurityTokenInvalidIssuerException("issuer"),
                ValidateAudience = true, ValidAudience = jwt.Audience.Length > 0 ? jwt.Audience : "urn:pso:not-configured",
                ValidateLifetime = true, RequireExpirationTime = true, RequireSignedTokens = true, ValidateIssuerSigningKey = true,
                // a token must name a key the JWKS publishes (kid): never fall back to trying every key, as jose and Nimbus do not either
                TryAllIssuerSigningKeys = false,
                ValidAlgorithms = jwt.Algorithms, ClockSkew = TimeSpan.FromSeconds(jwt.ClockSkewSeconds), NameClaimType = "sub", RoleClaimType = PsoClaims.Role,
            };
            if (jwt.Configured)
            {
                o.ConfigurationManager = new ConfigurationManager<OpenIdConnectConfiguration>(jwt.JwksUri, new JwksRetriever(), new HttpDocumentRetriever(JwksAccessPolicy.CreateClient(jwt)) { RequireHttps = false })
                { AutomaticRefreshInterval = TimeSpan.FromHours(1), RefreshInterval = TimeSpan.FromSeconds(30) };
            }
            else
            {
                o.TokenValidationParameters.SignatureValidator = (_, _) => throw new SecurityTokenSignatureKeyNotFoundException("JWT validation is not configured");
            }
            o.Events = new JwtBearerEvents
            {
                OnMessageReceived = ctx =>
                {
                    var h = ctx.Request.Headers.Authorization.ToString();
                    if (h.Length > 8192 + 7) ctx.Fail("token_too_large");
                    return Task.CompletedTask;
                },
                OnTokenValidated = async ctx =>
                {
                    var sub = ctx.Principal?.FindFirst("sub")?.Value;
                    if (string.IsNullOrWhiteSpace(sub)) { ctx.Fail("subject"); return; }
                    if (s.TokenChecks.Enabled)
                    {
                        // revocation list, then introspection: a rejection is the ordinary invalid-token 401 (the reason is only logged)
                        var raw = ctx.SecurityToken switch { JsonWebToken j => j.EncodedToken, _ => null };
                        var verdict = raw is null ? new TokenCheckResult(false, "unsupported_token") : await ctx.HttpContext.RequestServices.GetRequiredService<TokenChecks>().CheckAsync(raw);
                        if (!verdict.Accepted) { ctx.Fail("token_rejected"); return; }
                    }
                    var id = (ClaimsIdentity)ctx.Principal!.Identity!;
                    var scopes = id.FindAll("scope").Concat(id.FindAll("scp")).SelectMany(c => PsoClaims.Words(c.Value)).Distinct(StringComparer.Ordinal).ToList();
                    foreach (var sc in scopes) id.AddClaim(new Claim(PsoClaims.Scope, sc));
                    foreach (var r in PsoClaims.RolesOf(ctx.Principal!, jwt.RolesClaim).Distinct(StringComparer.Ordinal)) id.AddClaim(new Claim(PsoClaims.Role, r));
                },
                OnChallenge = async ctx =>
                {
                    ctx.HandleResponse();
                    var challenge = ctx.AuthenticateFailure is null && string.IsNullOrEmpty(ctx.Request.Headers.Authorization) ? "Bearer" : "Bearer error=\"invalid_token\"";
                    ctx.Response.Headers.WWWAuthenticate = challenge;
                    await PsoProblemWriter.WriteAsync(ctx.HttpContext, "unauthorized");
                },
                OnForbidden = ctx => PsoProblemWriter.WriteAsync(ctx.HttpContext, "forbidden"),
            };
        });
        if (s.TokenChecks.Enabled)
            services.AddSingleton(sp => new TokenChecks(s.TokenChecks, sp.GetService<TimeProvider>() ?? TimeProvider.System, sp.GetRequiredService<ILoggerFactory>().CreateLogger("Pso.Security.TokenChecks")));
        services.AddSingleton<IAuthorizationHandler, ScopesHandler>();
        services.AddAuthorizationBuilder().SetFallbackPolicy(new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build());
    }
}
