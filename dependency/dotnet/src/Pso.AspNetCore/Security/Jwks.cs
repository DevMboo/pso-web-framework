using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using Microsoft.IdentityModel.Protocols;
using Microsoft.IdentityModel.Protocols.OpenIdConnect;
using Microsoft.IdentityModel.Tokens;

namespace Pso.Security;

/// <summary>
/// Where signing keys may come from (the rule of the TypeScript orchestrator and the Spring starter): an endpoint that is, or resolves to, a
/// private, link-local (incl. the cloud metadata address), shared, reserved, multicast or unspecified address is refused unless approved by
/// its exact <c>host:port</c> (PSO_JWT_JWKS_PRIVATE_HOSTS, https only); loopback stays allowed; redirects are never followed. The address
/// is checked on every connection and the connection is made to exactly the address that was checked.
/// </summary>
public static class JwksAccessPolicy
{
    public static bool Blocked(IPAddress a)
    {
        if (IPAddress.IsLoopback(a)) return false;
        if (a.IsIPv4MappedToIPv6) return Blocked(a.MapToIPv4());
        var b = a.GetAddressBytes();
        if (a.AddressFamily == AddressFamily.InterNetwork)
        {
            int b0 = b[0], b1 = b[1];
            return b0 == 0 || b0 == 10 || (b0 == 100 && b1 >= 64 && b1 <= 127) || (b0 == 169 && b1 == 254) || (b0 == 172 && b1 >= 16 && b1 <= 31)
                || (b0 == 192 && b1 == 0) || (b0 == 192 && b1 == 168) || (b0 == 198 && (b1 == 18 || b1 == 19)) || b0 >= 224;
        }
        if (a.Equals(IPAddress.IPv6Any) || a.IsIPv6LinkLocal || a.IsIPv6SiteLocal || a.IsIPv6Multicast) return true;
        var first = (b[0] << 8) | b[1];
        if ((first & 0xfe00) == 0xfc00 || (first == 0x2001 && b[2] == 0x0d && b[3] == 0xb8)) return true;
        if (first == 0x0064 && b[2] == 0xff && b[3] == 0x9b) return Blocked(new IPAddress(b[12..16]));
        return false;
    }

    public static bool Approved(Uri jwks, IEnumerable<string> privateHosts) =>
        jwks.Scheme == "https" && privateHosts.Contains($"{jwks.Host.ToLowerInvariant()}:{jwks.Port}");

    /// <summary>The HTTP client of the JWKS requests: bounded, no redirects, the private authority when configured, the address policy.</summary>
    public static HttpClient CreateClient(JwtSettings cfg) =>
        CreateClient(new Uri(cfg.JwksUri), cfg.CaFile, cfg.PrivateHosts, "JWKS", "PSO_JWT_JWKS_CA_FILE", "PSO_JWT_JWKS_PRIVATE_HOSTS", TimeSpan.FromSeconds(5), 512 * 1024);

    /// <summary>
    /// A client for exactly one configured endpoint (JWKS, token introspection): no redirects, no proxy, the private authority when configured,
    /// the address policy checked on every connection, a bounded timeout and response size.
    /// </summary>
    public static HttpClient CreateClient(Uri endpoint, string? caFile, IEnumerable<string> privateHosts, string label, string caVariable, string privateHostsVariable, TimeSpan timeout, int maxResponseBytes)
    {
        var jwks = endpoint;
        var approved = Approved(jwks, privateHosts);
        X509Certificate2Collection? anchors = null;
        if (caFile is not null)
        {
            anchors = [];
            anchors.ImportFromPemFile(caFile);
            if (anchors.Count == 0) throw new PsoConfigurationException([$"{caVariable} contains no certificate: {caFile}"]);
        }
        var handler = new SocketsHttpHandler
        {
            AllowAutoRedirect = false, ConnectTimeout = timeout < TimeSpan.FromSeconds(5) ? timeout : TimeSpan.FromSeconds(5), UseProxy = false, PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            ConnectCallback = async (ctx, ct) =>
            {
                if (!string.Equals(ctx.DnsEndPoint.Host, jwks.Host, StringComparison.OrdinalIgnoreCase) || ctx.DnsEndPoint.Port != jwks.Port)
                    throw new HttpRequestException($"the {label} request was refused: it does not target the configured endpoint");
                var addresses = await Dns.GetHostAddressesAsync(ctx.DnsEndPoint.Host, ct);
                if (!approved && addresses.Any(Blocked))
                    throw new HttpRequestException($"the {label} request was refused: the {label} host is, or resolves to, a private, link-local, metadata or otherwise blocked address (approve it with {privateHostsVariable} = host:port)");
                var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
                try { await socket.ConnectAsync(addresses, ctx.DnsEndPoint.Port, ct); return new NetworkStream(socket, ownsSocket: true); }
                catch { socket.Dispose(); throw; }
            },
        };
        if (anchors is not null)
        {
            handler.SslOptions = new SslClientAuthenticationOptions
            {
                RemoteCertificateValidationCallback = (_, cert, _, errors) =>
                {
                    if (cert is null) return false;
                    if ((errors & SslPolicyErrors.RemoteCertificateNameMismatch) != 0) return false;
                    using var chain = new X509Chain();
                    chain.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
                    chain.ChainPolicy.CustomTrustStore.AddRange(anchors);
                    chain.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
                    return chain.Build(new X509Certificate2(cert));
                },
            };
        }
        return new HttpClient(handler) { Timeout = timeout, MaxResponseContentBufferSize = maxResponseBytes };
    }
}

/// <summary>Reads a bare JWKS document (not an OpenID discovery document) into the signing keys JwtBearer validates with.</summary>
public sealed class JwksRetriever : IConfigurationRetriever<OpenIdConnectConfiguration>
{
    public async Task<OpenIdConnectConfiguration> GetConfigurationAsync(string address, IDocumentRetriever retriever, CancellationToken cancel)
    {
        var json = await retriever.GetDocumentAsync(address, cancel);
        var set = new JsonWebKeySet(json);
        var cfg = new OpenIdConnectConfiguration { JwksUri = address, JsonWebKeySet = set };
        foreach (var k in set.GetSigningKeys()) cfg.SigningKeys.Add(k);
        return cfg;
    }
}
