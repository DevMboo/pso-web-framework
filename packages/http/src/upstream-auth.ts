import { currentPrincipal, ServiceTokenError, type ServiceTokens } from "@pso/security";
import type { UpstreamAuth } from "./upstream-security.ts";

/**
 * Service credentials on outbound calls (`Upstream.forward*` and `UpstreamClient`), for upstreams configured with `auth`:
 *   client-credentials  the orchestrator's own token (RFC 6749 §4.4)
 *   token-exchange      the verified caller's token exchanged for one meant for this upstream (RFC 8693)
 * Such an upstream never receives the caller's own token. A public route never carries credentials of any kind upstream.
 */
export class UpstreamCredentials {
  /** set by bootstrap() when an upstream uses service credentials (security.oauthClient) */
  static tokens: ServiceTokens | undefined;
}

export type ServiceAuthorization =
  /** the Authorization header to send */
  | { kind: "token"; authorization: string }
  /** no credentials on this call (public route) */
  | { kind: "none"; reason: string }
  /** the call cannot carry the configured credentials (token exchange without a verified caller token) */
  | { kind: "refused"; reason: string }
  /** the identity provider did not issue a token */
  | { kind: "failed"; code: string; oauthError?: string };

/** The Authorization an upstream configured with `auth` receives on this call. Never throws; never returns the caller's own token. */
export async function serviceAuthorization(auth: UpstreamAuth, o: { routePublic: boolean; callerAuthorization: string | undefined }): Promise<ServiceAuthorization> {
  if (o.routePublic) return { kind: "none", reason: "public route" };
  const tokens = UpstreamCredentials.tokens;
  if (!tokens) return { kind: "failed", code: "not_configured" };
  const params = { ...(auth.scope ? { scope: auth.scope } : {}), ...(auth.audience ? { audience: auth.audience } : {}), ...(auth.resource ? { resource: auth.resource } : {}) };
  try {
    if (auth.mode === "client-credentials") return { kind: "token", authorization: `Bearer ${await tokens.clientCredentials(params)}` };
    const m = /^Bearer ([\x21-\x7e]+)$/i.exec(o.callerAuthorization ?? "");
    // only a token the guard verified is exchanged: a header nobody checked is never sent to the identity provider
    if (!m || !currentPrincipal()) return { kind: "refused", reason: "token exchange needs the verified bearer token of the current request" };
    return { kind: "token", authorization: `Bearer ${await tokens.exchange(m[1]!, params)}` };
  } catch (e) {
    return e instanceof ServiceTokenError ? { kind: "failed", code: e.code, ...(e.oauthError ? { oauthError: e.oauthError } : {}) } : { kind: "failed", code: "network" };
  }
}
