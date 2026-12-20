import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PSO_SCHEMA, validateSpring } from "../src/spring-config.ts";
import { pso, tmp } from "./helpers.ts";

/**
 * `pso security:validate` judges the revocation-list and introspection settings of the orchestrator (through @pso/security's own
 * loader) and of Spring services (strict keys, SPR016), before anything runs, and never prints the client secret.
 */
const dirs: string[] = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

test("security:validate reports invalid introspection and revocation settings of the orchestrator and of a Spring service without printing the secret", { timeout: 180_000 }, async () => {
  const base = tmp("pso-tc-validate-"); dirs.push(base);
  const root = join(base, "w");
  assert.equal((await pso(base, "create", "workspace", "w", "--layout", "flat")).code, 0);
  assert.equal((await pso(root, "create", "orchestrator", "gw", "--structure", "legacy")).code, 0);
  assert.equal((await pso(root, "create", "service", "users", "--structure", "legacy")).code, 0);
  const SECRET = "LITERAL-CLIENT-SECRET-XYZ";
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^PSO_/.test(k)) delete process.env[k];
  try {
    Object.assign(process.env, { PSO_JWT_ISSUER: "https://idp.example.com", PSO_JWT_AUDIENCE: "pso-api", PSO_JWT_JWKS_URI: "https://idp.example.com/jwks" });
    const ok = await pso(root, "security:validate", "--json");
    assert.equal(ok.code, 0, ok.out + ok.err);

    // orchestrator: plain http to a public host, no client secret, a revocation file that does not exist
    Object.assign(process.env, { PSO_JWT_INTROSPECTION_URI: "http://idp.example.com/introspect", PSO_JWT_INTROSPECTION_CLIENT_ID: "gw", PSO_JWT_REVOCATION_FILE: "missing-revoked.json" });
    const bad = await pso(root, "security:validate", "--json");
    assert.equal(bad.code, 1, bad.out);
    const gw = (JSON.parse(bad.out) as { targets: Array<{ target: string; status: string; issues: Array<{ id: string }> }> }).targets.find((t) => t.target === "gw")!;
    assert.equal(gw.status, "invalid");
    assert.deepEqual(gw.issues.map((i) => i.id).sort(), ["PSO_SEC_INTROSPECTION_CLIENT", "PSO_SEC_INTROSPECTION_INSECURE", "PSO_SEC_REVOCATION_FILE"]);

    // a literal secret in the orchestrator's configuration file is refused and not echoed
    delete process.env["PSO_JWT_INTROSPECTION_URI"]; delete process.env["PSO_JWT_INTROSPECTION_CLIENT_ID"]; delete process.env["PSO_JWT_REVOCATION_FILE"];
    writeFileSync(join(root, "gw", "pso.config.json"), JSON.stringify({ ...(existsSync(join(root, "gw", "pso.config.json")) ? JSON.parse(readFileSync(join(root, "gw", "pso.config.json"), "utf8")) : {}), security: { authentication: { introspection: { uri: "https://idp.example.com/introspect", clientId: "gw", clientSecret: SECRET } } } }));
    const literal = await pso(root, "security:validate");
    assert.equal(literal.code, 1, literal.out);
    assert.match(literal.out, /PSO_CONFIG_PLAINTEXT_SECRET/);
    assert.ok(!literal.out.includes(SECRET) && !literal.err.includes(SECRET), "the secret is never printed");

    // Spring: the keys are known (strict binding would refuse an unknown one), and a literal client-secret is SPR016
    const yml = join(root, "users", "src", "main", "resources", "application.yml");
    const original = readFileSync(yml, "utf8");
    const block = (secret: string) => original.replace("      ca-file: ${PSO_JWT_JWKS_CA_FILE:}\n", `      ca-file: \${PSO_JWT_JWKS_CA_FILE:}\n      introspection:\n        uri: https://idp.example.com/introspect\n        client-id: users\n        client-secret: ${secret}\n        on-failure: closed\n      revocation:\n        file: /run/pso/revoked.json\n`);
    assert.notEqual(block("x"), original, "the template still has the ca-file line this test extends");
    const svc = (JSON.parse(readFileSync(join(root, "pso.workspace.json"), "utf8")) as { services: Array<{ name: string }> }).services.find((s) => s.name === "users")!;
    writeFileSync(yml, block("${PSO_JWT_INTROSPECTION_CLIENT_SECRET}"));
    assert.deepEqual(validateSpring(root, svc as never).filter((f) => /SPR002|SPR016/.test(f.id)), [], "known keys, placeholder secret");
    writeFileSync(yml, block(SECRET));
    const findings = validateSpring(root, svc as never);
    assert.ok(findings.some((f) => f.id === "SPR016" && f.severity === "critical"), JSON.stringify(findings));
    assert.ok(!JSON.stringify(findings).includes(SECRET));
    writeFileSync(yml, block("${PSO_JWT_INTROSPECTION_CLIENT_SECRET}").replace("introspection:\n", "introspection:\n        client-sekret: x\n"));
    assert.ok(validateSpring(root, svc as never).some((f) => f.id === "SPR002" && /client-sekret/.test(f.message)), "a misspelled key is still refused");
    assert.ok("introspection" in ((PSO_SCHEMA["security"] as Record<string, Record<string, unknown>>)["jwt"]!));
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
});
