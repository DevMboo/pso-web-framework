// PSO security testing: a TEST-ONLY token issuer. Each issuer creates its own ES256 key pair in memory (never written to disk, never
// shared between test runs), signs tokens for test identities (subject, scopes, roles, claims), and serves its key set on 127.0.0.1 only,
// so a real PSO service validates the tokens with its real security pipeline. It refuses to exist in a production process.
import { createServer, type Server } from "node:http";
import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";

export class TestSecurityError extends Error { constructor(m: string) { super(m); this.name = "TestSecurityError"; } }

/** PSO test utilities never run in production: PSO_ENV / NODE_ENV production, or an explicit PSO_TESTING_FORBIDDEN, stop them. */
export function assertTestEnvironment(what: string): void {
  const env = `${process.env["PSO_ENV"] ?? ""} ${process.env["NODE_ENV"] ?? ""}`.toLowerCase();
  if (/\bproduction\b/.test(env) || process.env["PSO_TESTING_FORBIDDEN"] === "1") throw new TestSecurityError(`${what} is a test utility and refuses to run in a production process (PSO_ENV/NODE_ENV=production)`);
}

export interface TestIdentity { sub: string; scopes?: string[]; roles?: string[]; tenant?: string; name?: string; email?: string; claims?: Record<string, unknown>; expiresInSeconds?: number }

const b64u = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

export class TestIssuer {
  readonly issuer: string;
  readonly audience: string;
  readonly kid = `pso-test-${randomUUID().slice(0, 8)}`;
  readonly #privateKey: KeyObject;
  readonly publicJwk: Record<string, unknown>;
  #server: Server | undefined;
  #url: string | undefined;

  constructor(o: { issuer?: string; audience?: string } = {}) {
    assertTestEnvironment("TestIssuer");
    this.issuer = o.issuer ?? "https://pso-test-issuer.invalid";
    this.audience = o.audience ?? "pso-api";
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.#privateKey = privateKey;
    this.publicJwk = { ...publicKey.export({ format: "jwk" }), kid: this.kid, alg: "ES256", use: "sig" };
  }

  get jwks(): { keys: Array<Record<string, unknown>> } { return { keys: [this.publicJwk] }; }

  /** A signed access token of the identity (ES256, `iss`, `aud`, `sub`, `scope`, `roles`, `iat`, `exp`). */
  token(id: TestIdentity): string {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "ES256", typ: "JWT", kid: this.kid };
    const payload = { iss: this.issuer, aud: this.audience, sub: id.sub, iat: now, nbf: now - 1, exp: now + (id.expiresInSeconds ?? 300), jti: randomUUID(),
      ...(id.scopes?.length ? { scope: id.scopes.join(" ") } : {}), ...(id.roles?.length ? { roles: id.roles } : {}), ...(id.tenant ? { tenant: id.tenant } : {}),
      ...(id.name ? { name: id.name } : {}), ...(id.email ? { email: id.email } : {}), ...(id.claims ?? {}) };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
    return `${input}.${b64u(sign("sha256", Buffer.from(input), { key: this.#privateKey, dsaEncoding: "ieee-p1363" }))}`;
  }

  /** `Authorization` header value for the identity. */
  bearer(id: TestIdentity): string { return `Bearer ${this.token(id)}`; }

  /** A token that must be refused: expired, for another audience, signed by an unknown key, or not signed at all. */
  invalidToken(kind: "expired" | "wrong-audience" | "unknown-key" | "unsigned", id: TestIdentity = { sub: "intruder" }): string {
    if (kind === "expired") return this.token({ ...id, expiresInSeconds: -60 });
    if (kind === "wrong-audience") return new TestIssuer({ issuer: this.issuer, audience: `${this.audience}-other` }).token(id);
    if (kind === "unknown-key") return new TestIssuer({ issuer: this.issuer, audience: this.audience }).token(id);
    return `${b64u(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64u(JSON.stringify({ iss: this.issuer, aud: this.audience, sub: id.sub, exp: Math.floor(Date.now() / 1000) + 300 }))}.`;
  }

  /** Serves the key set on 127.0.0.1 (a random port) and returns its URL. */
  async serve(): Promise<string> {
    if (this.#url) return this.#url;
    this.#server = createServer((req, res) => {
      if (req.url === "/jwks.json" || req.url === "/.well-known/jwks.json") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(this.jwks)); }
      else { res.writeHead(404); res.end(); }
    });
    await new Promise<void>((ok) => this.#server!.listen(0, "127.0.0.1", ok));
    const a = this.#server.address() as { port: number };
    this.#url = `http://127.0.0.1:${a.port}/jwks.json`;
    return this.#url;
  }

  /** The PSO variables a service reads to trust this issuer (after serve()). */
  env(): Record<string, string> {
    if (!this.#url) throw new TestSecurityError("call await issuer.serve() before issuer.env()");
    return { PSO_JWT_ISSUER: this.issuer, PSO_JWT_AUDIENCE: this.audience, PSO_JWT_JWKS_URI: this.#url, PSO_JWT_ALGORITHMS: "ES256" };
  }

  async close(): Promise<void> { if (this.#server) await new Promise<void>((ok) => this.#server!.close(() => ok())); this.#server = undefined; this.#url = undefined; }
}

export const createTestIssuer = (o?: { issuer?: string; audience?: string }): TestIssuer => new TestIssuer(o);

