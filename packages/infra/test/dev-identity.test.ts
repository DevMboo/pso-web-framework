import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEV_IDENTITY_DIR, INFRA_IGNORE_FILE, devIdentityVariables, ensureDevIdentity, mintLocalDevToken } from "../src/index.ts";

/**
 * Level 0 (0.3.2): the development identity of a workspace without pso.infra.json. PSO creates the key; the tokens are real (ES256,
 * verifiable with the published key set), bounded in time, and the key never reaches Git.
 */
const ws = (): string => mkdtempSync(join(tmpdir(), "pso-devid-"));
const part = (t: string, i: number): Record<string, unknown> => JSON.parse(Buffer.from(t.split(".")[i]!, "base64url").toString()) as Record<string, unknown>;

test("development identity: created once, stable across calls, workspace-scoped issuer, key set without private material", () => {
  const root = ws();
  const a = ensureDevIdentity(root, "Loja Online");
  assert.equal(a.created, true);
  assert.equal(a.issuer, "urn:pso:dev:loja-online"); assert.equal(a.audience, "loja-online");
  assert.ok(existsSync(join(root, ...DEV_IDENTITY_DIR.split("/"), "signing-key.pem")));
  assert.equal(readFileSync(join(root, ".infra", ".gitignore"), "utf8"), INFRA_IGNORE_FILE, "the key folder is ignored even in a workspace that had no .infra/");
  const b = ensureDevIdentity(root, "Loja Online");
  assert.equal(b.created, false); assert.equal(b.kid, a.kid); assert.equal(b.jwks, a.jwks);
  const key = (JSON.parse(a.jwks) as { keys: Array<Record<string, string>> }).keys[0]!;
  assert.deepEqual(Object.keys(key).sort(), ["alg", "crv", "kid", "kty", "use", "x", "y"], "public coordinates only: no \"d\"");
  assert.deepEqual(devIdentityVariables(a, "http://127.0.0.1:1/.well-known/jwks.json"), { PSO_JWT_ISSUER: a.issuer, PSO_JWT_AUDIENCE: a.audience, PSO_JWT_JWKS_URI: "http://127.0.0.1:1/.well-known/jwks.json", PSO_JWT_ALGORITHMS: "ES256" });
});

test("development token: ES256 signature verifiable with the key set, issuer/audience/scopes/expiry set, lifetime and subject bounded", () => {
  const root = ws();
  const { token, identity } = mintLocalDevToken(root, "shop", { sub: "dev", scopes: ["products:read", "products:write"], ttlSec: 600 });
  const [h, b, s] = token.split(".");
  const jwk = (JSON.parse(identity.jwks) as { keys: Array<Record<string, string>> }).keys[0]!;
  assert.ok(verify("sha256", Buffer.from(`${h}.${b}`), { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url")));
  assert.deepEqual(part(token, 0), { alg: "ES256", typ: "JWT", kid: identity.kid });
  const c = part(token, 1);
  assert.equal(c["iss"], "urn:pso:dev:shop"); assert.equal(c["aud"], "shop"); assert.equal(c["sub"], "dev");
  assert.deepEqual(c["scp"], ["products:read", "products:write"]); assert.equal(c["scope"], "products:read products:write");
  assert.equal((c["exp"] as number) - (c["iat"] as number), 600);
  assert.throws(() => mintLocalDevToken(root, "shop", { sub: "dev", scopes: [], ttlSec: 30 }), /between 60 and 86400/);
  assert.throws(() => mintLocalDevToken(root, "shop", { sub: "dev", scopes: [], ttlSec: 90_000 }), /between 60 and 86400/);
  assert.throws(() => mintLocalDevToken(root, "shop", { sub: "a b", scopes: [] }), /subject/);
});

test("development identity: a damaged key is reported, never silently replaced (tokens already handed out would stop working)", () => {
  const root = ws();
  ensureDevIdentity(root, "shop");
  writeFileSync(join(root, ...DEV_IDENTITY_DIR.split("/"), "signing-key.pem"), "not a key");
  assert.throws(() => ensureDevIdentity(root, "shop"), /not a valid private key/);
});

const hasGit = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;
test("development identity with real Git: the signing key is never staged", { skip: !hasGit && "git is not installed" }, () => {
  const root = ws();
  writeFileSync(join(root, "README.md"), "x\n");
  ensureDevIdentity(root, "shop");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: root, encoding: "utf8", windowsHide: true });
  git("init", "-q"); git("add", "-A");
  const staged = git("diff", "--cached", "--name-only").stdout.split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(staged, [".infra/.gitignore", "README.md"]);
});
