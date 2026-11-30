// End-to-end checks of a heterogeneous PSO stack (docker:up): through the edge (orchestrator -> billing) and, from inside the orchestrator
// container with its mutual-TLS client certificate, directly against every native service (the same reference CRUD on PostgreSQL).
//   node e2e-hetero.mjs <workspace dir> <token>
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const [ws, token] = process.argv.slice(2);
const ca = readFileSync(join(ws, ".infra/ca/local/ca.crt"));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `  ${detail}` : ""}`); };

function edge(method, path, body, auth = true) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: 8443, servername: "api.pso.localhost", path, method, ca, headers: { host: "api.pso.localhost:8443", ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) } }, (res) => {
      let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: d ? (() => { try { return JSON.parse(d); } catch { return d; } })() : null }));
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// ---- through the edge: edge -> orchestrator (Node) -> billing (ASP.NET Core)
const anon = await edge("GET", "/products", null, false);
check("edge: anonymous request is refused", anon.status === 401, `status ${anon.status} ${anon.body?.code ?? ""}`);
const sku = `KB-${Date.now() % 100000}`;
const created = await edge("POST", "/products", { sku, name: "Keyboard", price: "49.90" });
check("edge -> gateway -> billing(dotnet): create", created.status === 201 && created.body?.price === "49.90", `status ${created.status} ${JSON.stringify(created.body).slice(0, 160)}`);
const listed = await edge("GET", `/products?sku=${sku}`);
check("edge -> gateway -> billing(dotnet): list", listed.status === 200 && (listed.body?.items?.length ?? 0) === 1, `status ${listed.status}`);
const dup = await edge("POST", "/products", { sku, name: "Other", price: "1.00" });
check("edge: duplicate SKU is a 409 problem from the .NET service", dup.status === 409 && dup.body?.code === "PSO_HTTP_CONFLICT" && String(dup.headers["content-type"]).startsWith("application/problem+json"), `status ${dup.status} ${dup.body?.code ?? ""}`);
const bad = await edge("POST", "/products", { sku: "x", name: "", price: "-1" });
check("edge: validation problem with field names", bad.status === 400 && bad.body?.code === "PSO_VALIDATION_FAILED", `status ${bad.status} ${bad.body?.code}`);
check("edge: correlation id answered", typeof created.headers["x-correlation-id"] === "string");
check("edge: no Server header", created.headers["server"] === undefined, String(created.headers["server"] ?? ""));

// ---- every native service directly, over mutual TLS, from inside the orchestrator container
const services = [["billing", 8081, "/billing"], ["intelligence", 8082, "/intelligence"], ["reports", 8083, "/reports"], ["inventory", 8084, "/inventory"]];
const probe = `
const https = require("https"), fs = require("fs");
const [name, port, prefix, token, sku] = process.argv.slice(1);
const opts = { ca: fs.readFileSync("/run/pso/tls/ca.crt"), cert: fs.readFileSync("/run/pso/client/tls.crt"), key: fs.readFileSync("/run/pso/client/tls.key"), servername: name };
const call = (method, path, body, auth = true, client = true, chunked = false) => new Promise((res) => {
  const raw = body ? JSON.stringify(body) : null;
  const o = { host: name, port: Number(port), path: (path.startsWith("/health") ? "" : prefix) + path, method, ...opts, headers: { ...(auth ? { authorization: "Bearer " + token } : {}), ...(raw ? { "content-type": "application/json", ...(chunked ? {} : { "content-length": Buffer.byteLength(raw) }) } : {}) } };
  if (!client) { delete o.cert; delete o.key; }
  const r = https.request(o, (x) => { let d = ""; x.on("data", (c) => d += c); x.on("end", () => { let b = null; try { b = JSON.parse(d); } catch { b = d; } res({ s: x.statusCode, b, h: x.headers }); }); });
  r.on("error", (e) => res({ s: 0, b: e.code || e.message }));
  if (raw) r.write(raw); r.end();
});
(async () => {
  const out = {};
  out.noClientCert = (await call("GET", "/products", null, true, false)).s;
  out.anon = (await call("GET", "/products", null, false)).s;
  const c = await call("POST", "/products", { sku, name: " Desk ", price: "120.50" });
  out.create = [c.s, c.b && c.b.name, c.b && c.b.price, c.b && c.b.createdAt, c.h["content-type"]];
  const id = c.b && c.b.id;
  const l = await call("GET", "/products?name=desk&size=5&sort=price,desc");
  out.list = [l.s, l.b && l.b.totalItems, l.b && Object.keys(l.b).join(",")];
  out.dup = [(await call("POST", "/products", { sku, name: "Other", price: "1.00" })).b.code];
  const bad = await call("POST", "/products", { sku: "x", name: "", price: "-1" });
  out.bad = [bad.s, bad.b.code, (bad.b.errors || []).map((e) => e.field).filter((v, i, a) => a.indexOf(v) === i).sort().join(",")];
  const u = await call("PUT", "/products/" + id, { sku, name: "Desk 2", price: "99.99", active: false });
  out.update = [u.s, u.b && u.b.price, u.b && u.b.active];
  out.missing = [(await call("GET", "/products/00000000-0000-0000-0000-000000000000")).b.code];
  out.sort = [(await call("GET", "/products?sort=version")).s];
  const ch = await call("POST", "/products", { sku: sku + "C", name: "Chunked", price: "1.00" }, true, true, true);
  out.chunked = [ch.s];
  if (ch.b && ch.b.id) await call("DELETE", "/products/" + ch.b.id);
  out.del = (await call("DELETE", "/products/" + id)).s;
  out.after = (await call("GET", "/products/" + id)).s;
  const h = await call("GET", "/health/ready", null, false);
  out.ready = [h.s, h.b && h.b.status];
  console.log(JSON.stringify(out));
})();`;
for (const [name, port, prefix] of services) {
  const r = spawnSync("docker", ["exec", "hetero-local-gateway-1", "node", "-e", probe, name, String(port), prefix, token, `DS-${name.slice(0, 3).toUpperCase()}-${Date.now() % 10000}`], { encoding: "utf8" });
  let o;
  try { o = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { check(`${name}: probe ran`, false, (r.stderr || r.stdout).slice(0, 300)); continue; }
  check(`${name}: refuses a TLS client without certificate (mTLS)`, o.noClientCert === 0 || o.noClientCert >= 400, `→ ${o.noClientCert}`);
  check(`${name}: anonymous 401`, o.anon === 401);
  check(`${name}: create 201, trimmed, exact price, UTC timestamp`, o.create[0] === 201 && o.create[1] === "Desk" && o.create[2] === "120.50" && String(o.create[3]).endsWith("Z"), JSON.stringify(o.create));
  check(`${name}: page contract`, o.list[0] === 200 && o.list[1] === 1 && o.list[2] === "items,page,size,totalItems,totalPages", JSON.stringify(o.list));
  check(`${name}: duplicate -> conflict`, o.dup[0] === "PSO_HTTP_CONFLICT", JSON.stringify(o.dup));
  check(`${name}: validation problem fields`, o.bad[0] === 400 && o.bad[1] === "PSO_VALIDATION_FAILED" && o.bad[2] === "name,price,sku", JSON.stringify(o.bad));
  check(`${name}: update`, o.update[0] === 200 && o.update[1] === "99.99" && o.update[2] === false, JSON.stringify(o.update));
  check(`${name}: unknown id -> not_found`, o.missing[0] === "PSO_HTTP_NOT_FOUND", JSON.stringify(o.missing));
  check(`${name}: invalid sort -> 400`, o.sort[0] === 400);
  check(`${name}: chunked request body accepted`, o.chunked[0] === 201, JSON.stringify(o.chunked));
  check(`${name}: delete 204 then 404`, o.del === 204 && o.after === 404, `${o.del}/${o.after}`);
  check(`${name}: readiness UP (database)`, o.ready[0] === 200 && o.ready[1] === "UP", JSON.stringify(o.ready));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
