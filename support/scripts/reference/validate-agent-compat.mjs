#!/usr/bin/env node
// The deploy agent across versions, on a disposable Linux server (Docker container with sshd and nginx, reached over SSH with strict host
// keys; NOT an external machine). The path an existing user takes when they update PSO:
//   1. the rc.8 client (the installed 0.2.0-rc.8 libraries, loaded read-only) installs the rc.8 agent, exactly as rc.8 did;
//   2. the 0.3.0 client operates THAT agent with the same local store: identity, status, a backend release, a static shell release;
//   3. the 0.3.0 client upgrades the agent to the 0.3.0 build (a new release; identity, clients and deployments kept); the shell is
//      published again and now carries the CSP style nonce;
//   4. the rc.8 client still operates the 0.3.0 agent (protocol 1 on both sides); 5. the agent rolls back to the rc.8 build and back.
// Usage: node support/scripts/reference/validate-agent-compat.mjs [--rc8 <dir of the 0.2.0-rc.8 installation's node_modules>] [--evidence <file>]
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { request } from "node:http";
import { pathToFileURL } from "node:url";

if (process.platform === "win32") process.env["PATH"] = `C:/Windows/System32;${process.env["PATH"] ?? ""}`; // bsdtar (see the static tests)
const a = process.argv.slice(2);
const flag = (n) => { const i = a.indexOf(`--${n}`); return i < 0 ? undefined : a[i + 1]; };
const rc8 = resolve(flag("rc8") ?? join(process.env.LOCALAPPDATA ?? "", "PSO", "versions", "0.2.0-rc.8", "node_modules"));
if (!existsSync(join(rc8, "@pso", "deploy", "dist", "index.js"))) { console.error(`the 0.2.0-rc.8 libraries were not found in ${rc8}`); process.exit(2); }
const OLD = await import(pathToFileURL(join(rc8, "@pso", "deploy", "dist", "index.js")).href);
const NEW = await import(new URL("../../../packages/deploy/dist/index.js", import.meta.url).href);
const { buildFeiManifest } = await import(new URL("../../../packages/frontend/dist/node.js", import.meta.url).href);
const { LinuxTarget, makeAppRepo } = await import(new URL("../../../packages/deploy/test/target.ts", import.meta.url).href);
const { readFileSync } = await import("node:fs");

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: !!ok, ...(ok ? {} : { detail: String(detail).slice(0, 500) }) }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  (${String(detail).slice(0, 400)})`}`); return !!ok; };
const get = (port, host, path = "/") => new Promise((res, rej) => { const r = request({ host: "127.0.0.1", port, path, headers: { host }, agent: false, timeout: 8000 }, (x) => { let b = ""; x.on("data", (d) => (b += d)); x.on("end", () => res({ status: x.statusCode ?? 0, body: b, headers: x.headers })); }); r.on("error", rej); r.end(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONN = "compat";
const T = new LinuxTarget();
const work = mkdtempSync(join(tmpdir(), "pso-agent-compat-"));
const home = mkdtempSync(join(tmpdir(), "pso-agent-compat-home-"));
const creds = new NEW.MemoryCredentialProvider(); // one credential store, used by both clients (the same user's machine)
const oldCloud = new OLD.Cloud({ store: new OLD.LocalStore(home), creds });
const newCloud = () => new NEW.Cloud({ store: new NEW.LocalStore(home), creds });
const clean = (d) => JSON.parse(JSON.stringify(d));
async function deploy(cloud, decl) {
  const plan = await cloud.plan(CONN, clean(decl), undefined, work);
  if (plan.blockers.length) return { state: "BLOCKED", error: plan.blockers.join(" | ") };
  const d = await cloud.start(CONN, plan.app, plan.hash);
  const end = await cloud.follow(CONN, plan.app, d.id);
  return { state: end.effectiveState, error: end.error ?? "", plan };
}
const catalogDecl = (url) => ({
  name: "shop-catalog", environment: "testing", connection: { provider: "ssh", credentials: CONN }, source: { provider: "git", url, branch: "main" },
  service: { name: "catalog", runtime: "java", build: [["javac", "-d", "out", "Main.java"]], start: ["java", "-cp", "out", "Main"], health: { readyPath: "/health/ready", timeoutSeconds: 45 }, shutdownGraceSeconds: 10, internalPort: 21001, resources: { memoryMb: 64 }, requires: { java: ">=17" } },
  strategy: { type: "blue-green", proxy: "nginx", rollback: true, drainSeconds: 2, retention: { keep: 4 } }, proxy: { nginx: { listen: { http: 8080 } } },
});
// a static shell as `pso frontend:build` produces it in 0.3.0: the entry page carries the CSP nonce placeholder
const shell = (version) => {
  const d = mkdtempSync(join(work, "fei-")); mkdirSync(join(d, "dist", "assets"), { recursive: true });
  writeFileSync(join(d, "dist", "index.html"), `<!doctype html><html><head><meta name="pso-csp-nonce" content="__PSO_CSP_NONCE__"><script type="module" src="/assets/main-${version}.js"></script></head><body>shell ${version}</body></html>`);
  writeFileSync(join(d, "dist", "assets", `main-${version}.js`), `console.log(${JSON.stringify(version)});`);
  buildFeiManifest({ dir: d, definition: { name: "fei-shop", orchestrator: { service: "gateway" }, microfrontends: [] }, version, basePath: "/" });
  return join(d, "dist");
};
const feiDecl = (dist) => ({
  name: "shop-fei", environment: "testing", connection: { provider: "ssh", credentials: CONN }, source: { provider: "artifact", path: dist },
  services: [{ name: "shell", runtime: "static", static: { site: "shop", kind: "fei", basePath: "/", api: { upstreamPort: 21001 } } }], // as `pso frontend:deploy:init` declares it
  strategy: { type: "static", proxy: "nginx" }, proxy: { nginx: { domains: ["shop.test"], listen: { http: 8080 } } },
});
const nonceOf = (r) => /'nonce-([^']+)'/.exec(String(r.headers["content-security-policy"] ?? ""))?.[1];

try {
  T.start(); await T.waitSsh();
  const ed = oldCloud.hostKeys("127.0.0.1", T.sshPort).find((k) => k.type === "ed25519");
  oldCloud.add({ name: CONN, host: "127.0.0.1", port: T.sshPort, user: "pso", auth: "key", keyPath: T.keyFile }, ed.fingerprint);
  const inst = await oldCloud.installAgent(CONN, { mode: "development", environment: "testing", yes: true });
  check(`the rc.8 client installs the rc.8 agent (${inst.version})`, inst.version === "0.2.0", JSON.stringify(inst));
  const fp = inst.fingerprint;

  // 2. the 0.3.0 client on the rc.8 agent
  let cloud = newCloud();
  const t1 = await cloud.test(CONN);
  check("the 0.3.0 client connects to the rc.8 agent: same protocol, pinned identity verified", t1.ok && cloud.get(CONN).agentFingerprint === fp, JSON.stringify(t1.steps));
  const who = await cloud.with(CONN, (c) => c.call("whoami", {}));
  check("whoami through the 0.3.0 client reports the rc.8 agent (0.2.0) and the enrolled superadministrator", who.agentVersion === "0.2.0" && who.role === "superadmin", JSON.stringify(who));
  // the administrator step of the rc.8 agent's own provisioning plan (nginx include directory, the narrow sudo rule), as an administrator runs it
  const prov = await cloud.with(CONN, (c) => c.call("provision.plan", {}));
  await cloud.with(CONN, (c) => c.call("provision.apply", {}));
  const admin = T.shStdin(prov.adminScript);
  check("the rc.8 agent's provisioning plan prepares the server (administrator step)", admin.code === 0 && T.sh("nginx -t").code === 0, admin.out.slice(-300));
  // static sites live where the web server can read them: a directory the administrator gives to the deploy user (docs: native deployment)
  T.sh("install -d -o pso -g pso -m 755 /srv/pso-sites");
  const pol = await cloud.with(CONN, (c) => c.call("policy.set", { changes: { allowedStrategies: ["blue-green", "static"], staticRoot: "/srv/pso-sites" } })).then(() => "", (e) => e.message);
  check("the rc.8 agent's policy permits static frontends in the administrator's site root", pol === "", pol);
  const cat = makeAppRepo(join(work, "cat-src"), "catalog", "v1"); const url = T.putRepo(join(work, "cat-src"), "shop-catalog"); void cat;
  let r = await deploy(cloud, catalogDecl(url));
  check("the 0.3.0 client deploys a backend release through the rc.8 agent (blue-green, nginx)", r.state === "COMPLETED", `${r.state} ${r.error}`);
  const ready = () => T.sh("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:21001/health/ready").out.trim();
  check("the backend answers at its stable internal address (the agent's nginx)", ready() === "200", ready());
  r = await deploy(cloud, feiDecl(shell("1.0.0")));
  check("the 0.3.0 client publishes a 0.3.0 shell through the rc.8 agent", r.state === "COMPLETED", `${r.state} ${r.error}`);
  let page = await get(T.httpPort, "shop.test", "/");
  check("the rc.8 agent serves the 0.3.0 shell", page.status === 200 && /shell 1\.0\.0/.test(page.body), `${page.status} ${page.body.slice(0, 120)}`);
  const rc8Nonce = nonceOf(page);
  // stated, not hidden: the rc.8 agent predates the nonce; its CSP has no style nonce and the placeholder stays in the page
  check("as expected of the rc.8 agent: no style nonce in its CSP (Angular component styles need the 0.3.0 agent)", !rc8Nonce && /__PSO_CSP_NONCE__/.test(page.body), String(page.headers["content-security-policy"]));

  // 3. upgrade to the 0.3.0 build
  const up = cloud.upgradeAgent(CONN);
  check(`agent:upgrade installs the 0.3.0 build as a new release (${up.previous} -> ${up.release}), keeping the rc.8 release`, up.changed && up.to === "0.3.0" && up.release.startsWith("0.3.0+") && up.previous.startsWith("0.2.0+"), JSON.stringify(up));
  await sleep(1500);
  cloud = newCloud();
  const t2 = await cloud.test(CONN);
  check("after the upgrade: same pinned identity (nothing re-enrolled)", t2.ok && cloud.get(CONN).agentFingerprint === fp, JSON.stringify(t2.steps));
  const who2 = await cloud.with(CONN, (c) => c.call("whoami", {}));
  check("whoami reports agent 0.3.0", who2.agentVersion === "0.3.0", JSON.stringify(who2));
  const st = await cloud.with(CONN, (c) => c.call("release.status", { app: "shop-catalog" }));
  check("the backend release deployed by the rc.8 agent is still active and known", JSON.stringify(st).includes("catalog") && ready() === "200", JSON.stringify(st).slice(0, 300));
  r = await deploy(cloud, feiDecl(shell("1.1.0")));
  check("a new shell release through the 0.3.0 agent", r.state === "COMPLETED", `${r.state} ${r.error}`);
  page = await get(T.httpPort, "shop.test", "/");
  const n1 = nonceOf(page);
  check("the 0.3.0 agent's CSP carries a style nonce, and the entry page carries the same value", page.status === 200 && /shell 1\.1\.0/.test(page.body) && !!n1 && page.body.includes(`content="${n1}"`) && !page.body.includes("__PSO_CSP_NONCE__"), String(page.headers["content-security-policy"]));
  const page2 = await get(T.httpPort, "shop.test", "/");
  check("the nonce is new for every response", !!nonceOf(page2) && nonceOf(page2) !== n1);

  // 4. the rc.8 client on the 0.3.0 agent
  const old = await oldCloud.test(CONN);
  const whoOld = await oldCloud.with(CONN, (c) => c.call("whoami", {}));
  check("the rc.8 client still operates the 0.3.0 agent (protocol 1, same identity)", old.ok && whoOld.agentVersion === "0.3.0", JSON.stringify(old.steps));

  // 5. rollback of the agent and forward again
  const rb = cloud.rollbackAgent(CONN);
  check(`agent:rollback returns to the rc.8 build (${rb.to})`, String(rb.to).startsWith("0.2.0+"), JSON.stringify(rb));
  await sleep(1500);
  cloud = newCloud();
  const who3 = await cloud.with(CONN, (c) => c.call("whoami", {}));
  check("after the rollback the rc.8 agent answers with the same identity", who3.agentVersion === "0.2.0" && (await cloud.test(CONN)).ok);
  page = await get(T.httpPort, "shop.test", "/");
  check("the shell keeps being served across the agent rollback (nginx and the site are not the agent's process)", page.status === 200 && /shell 1\.1\.0/.test(page.body), String(page.status));
  const fw = cloud.upgradeAgent(CONN);
  await sleep(1500);
  cloud = newCloud();
  check(`and forward to the 0.3.0 build again (${fw.release})`, String(fw.release).startsWith("0.3.0+") && (await cloud.with(CONN, (c) => c.call("whoami", {}))).agentVersion === "0.3.0");
  check("validation ran to completion", true);
} catch (e) {
  check("validation ran to completion", false, e.stack ?? e.message);
} finally {
  if (!a.includes("--keep")) T.stop(); else console.log(`kept ${T.name}`);
}
const failed = results.filter((x) => !x.ok).length;
const ev = flag("evidence");
if (ev) writeFileSync(resolve(ev), JSON.stringify({ date: new Date().toISOString(), environment: "Docker container (Alpine, sshd, nginx, Node 24, OpenJDK) on the development machine, reached over SSH; not an external machine", rc8Libraries: "the installed 0.2.0-rc.8 @pso/deploy, loaded read-only", checks: results.length, passed: results.length - failed, results }, null, 2) + "\n");
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
