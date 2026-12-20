import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InfraError } from "./contract.ts";
import { atomicWrite, protectFile, readText } from "./fsutil.ts";
import { INFRA_IGNORE_FILE } from "./layout.ts";

/**
 * Level 0 (0.3.2): the development identity of a workspace without pso.infra.json.
 *
 * `pso dev` must start a service whose routes are protected (the default orchestrator) with nothing prepared by hand: no key, no
 * certificate, no identity provider, no Docker. Security is NOT switched off for that: PSO creates a real ES256 signing key on first use,
 * `pso dev` serves its public key set on loopback for the services it starts, and `pso dev:token` signs real tokens with it. The services
 * verify them exactly as in production (issuer, audience, expiry, signature, scopes).
 *
 * The key exists for development only: it lives in .infra/identity/dev/ (never committed: the .infra/ ignore rules), plain http to the key
 * set is accepted by the security runtimes only for loopback outside production, and a workspace that declares its infrastructure
 * (pso.infra.json) uses the identity provider declared there instead.
 */
export const DEV_IDENTITY_DIR = ".infra/identity/dev";
const KEY_FILE = "signing-key.pem";

export interface DevIdentity {
  /** stable for the workspace: tokens stay valid across `pso dev` sessions until they expire */
  issuer: string;
  audience: string;
  kid: string;
  /** the public key set (JSON text) */
  jwks: string;
  keyFile: string;
  /** the key was created by this call */
  created: boolean;
}

const b64 = (b: Buffer | string): string => Buffer.from(b).toString("base64url");
const slug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";

/** The development identity of the workspace, creating its signing key the first time. */
export function ensureDevIdentity(root: string, workspaceName: string): DevIdentity {
  const dir = join(root, ...DEV_IDENTITY_DIR.split("/"));
  const keyFile = join(dir, KEY_FILE);
  let pem = readText(keyFile);
  let created = false;
  if (pem) {
    try { createPrivateKey(pem); } catch { throw new InfraError(`${DEV_IDENTITY_DIR}/${KEY_FILE} is not a valid private key`, "PSO_DEV_IDENTITY_KEY", `Delete it: the next pso dev creates a new one (tokens signed with the old key stop working)`); }
  } else {
    mkdirSync(dir, { recursive: true });
    // the key must never become visible to Git, even in a workspace made before the .infra/ ignore rules existed
    const inner = join(root, ".infra", ".gitignore");
    if (!existsSync(inner)) writeFileSync(inner, INFRA_IGNORE_FILE);
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    atomicWrite(keyFile, pem, { sensitive: true });
    protectFile(keyFile);
    created = true;
  }
  const jwk = createPublicKey(createPrivateKey(pem)).export({ format: "jwk" }) as Record<string, string>;
  const kid = createHash("sha256").update(JSON.stringify({ crv: jwk["crv"], kty: jwk["kty"], x: jwk["x"], y: jwk["y"] })).digest("base64url").slice(0, 16);
  const jwks = JSON.stringify({ keys: [{ kty: jwk["kty"], crv: jwk["crv"], x: jwk["x"], y: jwk["y"], kid, alg: "ES256", use: "sig" }] });
  const name = slug(workspaceName);
  return { issuer: `urn:pso:dev:${name}`, audience: name, kid, jwks, keyFile, created };
}

/** The variables that point a service at the development identity (one coherent group: see mergeProcessEnvironment). */
export function devIdentityVariables(id: DevIdentity, jwksUri: string): Record<string, string> {
  return { PSO_JWT_ISSUER: id.issuer, PSO_JWT_AUDIENCE: id.audience, PSO_JWT_JWKS_URI: jwksUri, PSO_JWT_ALGORITHMS: "ES256" };
}

export const DEV_TOKEN_MAX_TTL = 24 * 3600;

/** Signs a development token with the workspace's development key. */
export function mintLocalDevToken(root: string, workspaceName: string, o: { sub: string; scopes: string[]; ttlSec?: number }): { token: string; expiresAt: string; identity: DevIdentity } {
  const ttl = o.ttlSec ?? 3600;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > DEV_TOKEN_MAX_TTL) throw new InfraError(`the token lifetime must be between 60 and ${DEV_TOKEN_MAX_TTL} seconds`, "PSO_DEV_TOKEN_TTL");
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(o.sub)) throw new InfraError("the subject must be 1-64 letters, digits or . _ @ -", "PSO_DEV_TOKEN_SUB");
  const id = ensureDevIdentity(root, workspaceName);
  const pem = readText(id.keyFile)!;
  const now = Math.floor(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg: "ES256", typ: "JWT", kid: id.kid }));
  const body = b64(JSON.stringify({ iss: id.issuer, aud: id.audience, sub: o.sub, scp: o.scopes, scope: o.scopes.join(" "), iat: now, nbf: now - 5, exp: now + ttl }));
  const sig = sign("sha256", Buffer.from(`${head}.${body}`), { key: createPrivateKey(pem), dsaEncoding: "ieee-p1363" });
  return { token: `${head}.${body}.${b64(sig)}`, expiresAt: new Date((now + ttl) * 1000).toISOString(), identity: id };
}
