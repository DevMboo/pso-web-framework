import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CloudError, NOT_ON_KUBERNETES, describeConnection, kubeManifest, loadImages, rbacManifests, redactValue, validateDeployment,
  type Cloud, type DeploymentDecl, type KubeDeployment, type KubePlan, type KubernetesProvider, type SignedManifest,
} from "@pso/deploy";
import { loadWorkspace, orchestratorsOf } from "@pso/core";
import { CliError } from "./fsx.ts";
import { str } from "./args.ts";
import { emit, json, type Ctx } from "./commands.ts";

/**
 * The CLI side of the Kubernetes connection provider. The same commands as for a Linux server (connection:add/test, environment:*, trust:*,
 * release:sign/plan/deploy/status/history/rollback/logs) route here when the environment's connection is a Kubernetes one; every command that
 * needs the PSO agent (agent:*, approvals, nginx, systemd, server policy...) fails with the reason instead of doing nothing.
 */
export interface KubeEnv { cloud: Cloud; root: string; decl: DeploymentDecl; conn: string; pipeline: { name: string } | undefined; overrides: string[] }
export interface KubeDeps { env(ctx: Ctx, name: string): KubeEnv; root(ctx: Ctx): string; cloud(): Cloud; secret(prompt: string): Promise<string>; yes(ctx: Ctx, what: string): void }

const GUIDANCE: Record<string, string> = {
  "connection:key": "a Kubernetes connection has no SSH key: kubectl authenticates with the credentials of the kubeconfig context",
  "connection:rotate": "rotate the credentials of the kubeconfig context with your cluster's tooling; PSO stores none for a Kubernetes connection",
  "connection:revoke": "revoke access by removing the RoleBinding (or the user's credentials) in the cluster; `pso connection:remove` forgets the connection here",
  "connection:tunnel": "use `kubectl port-forward` with the same context",
  "agent:install": "there is no agent in a cluster: an administrator applies the Role printed by `pso environment:plan <env>` instead",
  "agent:enroll": "access to a cluster is granted with a RoleBinding, not an enrollment token", "agent:status": "there is no agent in a cluster", "agent:upgrade": "there is no agent in a cluster",
  "agent:releases": "there is no agent in a cluster", "agent:rollback": "there is no agent in a cluster", "agent:uninstall": "there is no agent in a cluster",
  "environment:provision": "PSO never creates namespaces or RBAC objects: an administrator applies the manifests printed by `pso environment:plan <env>`",
  "environment:policy": "the server policy lives in the agent; on Kubernetes the Role and RoleBinding decide who may deploy, and signed releases are always required",
  "environment:access": "grant or revoke access with RoleBindings (`pso environment:plan <env>` prints the Role)",
  "environment:network": "use your cluster's tooling; PSO applies a default-deny NetworkPolicy per application", "environment:privileges": "use `pso connection:test <connection>`: it reports the namespace permissions and whether the identity is a cluster administrator",
  "release:approve": "approvals are kept by the agent; on Kubernetes use your review process (for example a protected CI job) before `release:deploy`",
  "release:cancel": "a rollout is not cancelled half-way by PSO: use `pso release:rollback <env> --yes`", "release:recover": "the cluster reconciles Deployments itself: use `pso release:status` and `pso release:rollback`",
  "release:service": "use `kubectl rollout restart` or `kubectl scale` with the same context (PSO only applies signed releases)", "release:audit": "the cluster's audit log is configured by its administrator; PSO's local audit trail is in PSO_CLOUD_HOME/audit.jsonl",
  "release:url": "traffic enters through your Ingress or Gateway, which PSO does not manage", "release:endpoints": "release metadata of endpoints is not published to a cluster",
  "release:config": "use `pso release:status <env> --json` (images, releases) and `kubectl get deployment -o yaml`; secret values are never shown", "release:nginx": "nginx is not managed on Kubernetes",
};
const ENV_COMMANDS = new Set(["environment:inspect", "environment:plan", "environment:provision", "environment:secret", "environment:policy", "environment:access", "environment:network", "environment:privileges", "release:sign", "release:verify", "trust:list", "trust:add", "trust:revoke", "release:plan", "release:approve", "release:deploy", "release:status", "release:history", "release:cancel", "release:rollback", "release:recover", "release:logs", "release:service", "release:audit", "release:url", "release:endpoints", "release:config", "release:nginx"]);
const CONN_COMMANDS = new Set(["connection:test", "connection:key", "connection:rotate", "connection:revoke", "connection:tunnel", "agent:install", "agent:enroll", "agent:status", "agent:upgrade", "agent:releases", "agent:rollback", "agent:uninstall"]);
export const KUBE_ROUTED = new Set([...ENV_COMMANDS, ...CONN_COMMANDS, "connection:add", "connection:list", "environment:add"]);

const notHere = (cmd: string): never => { throw new CliError(`\`pso ${cmd}\` does not apply to a Kubernetes connection: ${NOT_ON_KUBERNETES}`, GUIDANCE[cmd] ? GUIDANCE[cmd][0]!.toUpperCase() + GUIDANCE[cmd].slice(1) : undefined); };
const signedFrom = (ctx: Ctx): SignedManifest | undefined => { const f = str(ctx.flags["signed"]); if (!f) return undefined; try { return JSON.parse(readFileSync(f, "utf8")) as SignedManifest; } catch { throw new CliError(`cannot read the signed manifest ${f}`, "Create one with pso release:sign"); } };

const READY = "/health/ready", LIVE = "/health/live";
/**
 * Without `health.path` the liveness probe is the readiness one, and an outage of Redis would restart healthy orchestrators. The ones of this
 * workspace answer /health/live, which looks at no dependency. Every other service keeps what its declaration says: PSO cannot know that an
 * application it did not generate has that path, and a liveness probe that answers 404 restarts it for ever.
 */
export function withOrchestratorLiveness(root: string, decl: DeploymentDecl): DeploymentDecl {
  const ws = loadWorkspace(root).config; if (!ws) return decl;
  const names = new Set(orchestratorsOf(ws).map((s) => s.name));
  const fix = <T extends NonNullable<DeploymentDecl["service"]>>(s: T): T => (names.has(s.name) && s.health?.path === undefined && (s.health?.readyPath ?? READY) === READY ? { ...s, health: { ...s.health, path: LIVE, readyPath: READY } } : s);
  return { ...decl, ...(decl.service ? { service: fix(decl.service) } : {}), ...(decl.services ? { services: decl.services.map(fix) } : {}) };
}

export function formatKubePlan(p: KubePlan): string {
  const L: string[] = [];
  L.push(`Kubernetes plan ${p.hash.slice(0, 12)}  (${p.app} -> ${p.environment}, context ${p.context}, namespace ${p.namespace}, Kubernetes ${p.server.version})`);
  L.push(`  release       ${p.currentRelease ?? "(none active)"}  ->  ${p.release} (sequence ${p.sequence}, images file sha256 ${p.imagesSha256.slice(0, 16)}…)`);
  L.push(`  provenance    ${p.provenance.authenticity === "verified" ? `AUTHENTIC, signed by ${p.provenance.signer?.name} (sequence ${p.provenance.sequence}); integrity ${p.provenance.integrity}` : `NOT authentic: ${p.provenance.authenticity}; integrity ${p.provenance.integrity}`}`);
  L.push(`  strategy      ${p.strategy === "rolling" ? "rolling (RollingUpdate: maxUnavailable 0, maxSurge 1; the old pods serve until the new ones are ready)" : "recreate (the old pods stop first: DOWNTIME EXPECTED)"}`);
  L.push("  images"); for (const [s, i] of Object.entries(p.images)) L.push(`    ${s.padEnd(16)} ${i}`);
  if (p.objects.length) { L.push(`  changes (server-side dry run, field manager pso)`); for (const o of p.objects) { L.push(`    ${o.action.padEnd(9)} ${o.kind}/${o.name}`); for (const c of o.changes.slice(0, 20)) L.push(`                ${c}`); if (o.changes.length > 20) L.push(`                ... ${o.changes.length - 20} more`); } }
  L.push(`  rollback      ${p.rollback.eligible ? `eligible, to ${p.rollback.to}` : "NOT eligible"}. ${p.rollback.note}`);
  L.push("  not applicable on Kubernetes"); for (const n of p.notApplicable) L.push(`    - ${n}`);
  for (const w of p.warnings) L.push(`  warning       ${w}`);
  for (const b of p.blockers) L.push(`  BLOCKED       ${b}`);
  return L.join("\n");
}
export function formatKubeDeployment(d: KubeDeployment): string {
  const L = [`${d.kind} ${d.id}: ${d.state}   release ${d.release} (previous ${d.previousRelease ?? "none"})`];
  for (const s of d.services) {
    L.push(`  ${s.outcome.toUpperCase().padEnd(15)} ${s.service.padEnd(16)} ${s.detail}`);
    if (s.log) L.push(`    last lines of ${s.log.pod}${s.log.previous ? ", from the container that stopped" : ""} (sanitized):`, ...s.log.text.split(/\r?\n/).map((l) => `      | ${l}`));
  }
  if (d.error) L.push(`  error: ${d.error}`);
  if (d.rollback) L.push(`  automatic rollback:`, ...formatKubeDeployment(d.rollback).split("\n").map((l) => "    " + l));
  return L.join("\n");
}

function environmentAdd(ctx: Ctx, cloud: Cloud, root: string): number {
  const envName = ctx.positionals[0]!; const conn = str(ctx.flags["connection"])!;
  for (const f of ["repo", "branch", "tag", "commit", "start", "build", "domain", "http-port"]) if (ctx.flags[f] !== undefined) throw new CliError(`--${f} does not apply to a Kubernetes environment (connection ${conn})`, "A Kubernetes release is a signed file of image digests: build and push the images in your CI, then list them in deploy/<environment>.images.json");
  const strategy = str(ctx.flags["strategy"]) ?? "rolling"; if (!["rolling", "recreate"].includes(strategy)) throw new CliError("on Kubernetes --strategy is rolling or recreate");
  const runtime = str(ctx.flags["runtime"]) ?? "node"; if (!["node", "java"].includes(runtime)) throw new CliError("--runtime is node or java");
  const service = str(ctx.flags["service"]) ?? "app"; const port = Number(str(ctx.flags["port"]) ?? 8080);
  const imagesPath = `deploy/${envName}.images.json`;
  const decl: Record<string, unknown> = {
    name: service, environment: envName, connection: { provider: "kubernetes", credentials: conn }, source: { provider: "artifact", path: imagesPath },
    service: { name: service, runtime, port, instances: 2, health: { readyPath: runtime === "java" ? "/actuator/health" : "/health/ready", timeoutSeconds: 300 }, shutdownGraceSeconds: 30, route: { path: "/" } },
    strategy: strategy === "recreate" ? { type: "recreate", downtimeAcknowledged: true, autoRollback: true, retention: { keep: 5 } } : { type: "rolling", autoRollback: true, retention: { keep: 5 } },
  };
  decl["service"] = withOrchestratorLiveness(root, decl as unknown as DeploymentDecl).service;
  const errs = validateDeployment(decl).filter((d) => d.level === "error"); if (errs.length) throw new CliError(`the generated declaration is invalid:\n${errs.map((e) => `  ${e.path}: ${e.message}`).join("\n")}`);
  const files: Record<string, string> = {
    [`deploy/${envName}.deployment.pso.ts`]: `import { defineDeployment } from "@pso/deploy";\n\n// Deploys to the Kubernetes namespace of the connection "${conn}" (a kubeconfig context; no credential is stored by PSO).\n// The release is ${imagesPath}: one image per service, pinned to a digest, signed with \`pso release:sign\`. Read statically: nothing here is executed.\nexport default defineDeployment(${JSON.stringify(decl, null, 2)});\n`,
    [imagesPath]: `${JSON.stringify({ images: { [service]: "CHANGE_ME/registry/repository@sha256:<digest of the pushed image>" } }, null, 2)}\n`,
  };
  const out: Array<{ path: string; action: string }> = [];
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel); const exists = existsSync(abs);
    if (exists && ctx.flags["force"] !== true) { out.push({ path: rel, action: "exists (kept; use --force to replace)" }); continue; }
    if (ctx.flags["dry-run"] !== true) { mkdirSync(dirname(abs), { recursive: true }); writeFileSync(abs, text); }
    out.push({ path: rel, action: exists ? "replaced" : "created" });
  }
  void cloud;
  emit(ctx, { dryRun: ctx.flags["dry-run"] === true, provider: "kubernetes", files: out }, `${out.map((o) => `${ctx.flags["dry-run"] === true ? "[dry-run] " : ""}${o.action.padEnd(10)} ${o.path}`).join("\n")}\nNext: put the pushed image digests in ${imagesPath}, \`pso release:sign ${envName} --signer <name> --sequence 1\`, then \`pso release:plan ${envName} --signed <file>\``);
  return 0;
}

/** Runs the command when it concerns a Kubernetes connection; `undefined` means "not Kubernetes: run the SSH implementation". */
export async function kubeCommand(cmd: string, ctx: Ctx, d: KubeDeps): Promise<number | undefined> {
  if (cmd === "connection:add") {
    const provider = str(ctx.flags["provider"]) ?? "ssh";
    if (provider === "ssh") { for (const f of ["context", "namespace", "kubeconfig"]) if (ctx.flags[f] !== undefined) throw new CliError(`--${f} needs --provider kubernetes`); return undefined; }
    if (provider !== "kubernetes") throw new CliError("--provider is ssh or kubernetes", "AWS, Azure and Google Cloud providers do not exist; PSO deploys to a server over SSH or to a Kubernetes namespace");
    for (const f of ["host", "user", "port", "auth", "key", "jump", "timeout", "accept-host-key", "passphrase-stdin", "password-stdin"]) if (ctx.flags[f] !== undefined) throw new CliError(`--${f} is an SSH option; a Kubernetes connection takes --context, --namespace and optionally --kubeconfig`);
    const name = ctx.positionals[0]; if (!name) throw new CliError("Missing connection name");
    const context = str(ctx.flags["context"]); const namespace = str(ctx.flags["namespace"]); if (!context || !namespace) throw new CliError("--context and --namespace are required with --provider kubernetes");
    const cloud = d.cloud(); const kc = str(ctx.flags["kubeconfig"]);
    const rec = cloud.addKubernetes({ name, context, namespace, ...(kc ? { kubeconfig: kc } : {}) });
    emit(ctx, describeConnection(rec), `connection ${rec.name} added: Kubernetes context ${context}, namespace ${namespace}${rec.kubernetes?.kubeconfig ? `, kubeconfig ${rec.kubernetes.kubeconfig}` : " (default kubeconfig)"}\n  no secret is stored by PSO: kubectl authenticates with the context's own credentials; PSO never reads or writes the kubeconfig\n  next: pso connection:test ${rec.name}`);
    return 0;
  }
  if (cmd === "connection:list") {
    const rows = d.cloud().list(); if (!rows.some((r) => r.provider === "kubernetes")) return undefined;
    emit(ctx, rows, rows.map((c) => c.provider === "kubernetes" ? `${c.name.padEnd(16)} kubernetes context ${c.kubernetes?.context} namespace ${c.kubernetes?.namespace}${c.kubernetes?.kubeconfig ? ` (kubeconfig ${c.kubernetes.kubeconfig})` : ""}` : `${c.name.padEnd(16)} ${c.user}@${c.host}:${c.port}  ${c.auth.padEnd(8)} agent ${c.agentFingerprint ? "pinned" : "not installed"}  ${c.enrolled ? `enrolled as ${c.role}` : "not enrolled"}${c.revoked ? "  REVOKED" : ""}`).join("\n"));
    return 0;
  }
  if (cmd === "environment:add") {
    const conn = str(ctx.flags["connection"]); const cloud = d.cloud(); const rec = conn ? cloud.store.connection(conn) : undefined;
    if (rec?.provider !== "kubernetes") { if (ctx.flags["port"] !== undefined) throw new CliError("--port applies to Kubernetes environments (for a server, see --strategy recreate and the declaration's port)"); return undefined; }
    if (!ctx.positionals[0]) throw new CliError("Missing environment name");
    return environmentAdd(ctx, cloud, d.root(ctx));
  }
  if (CONN_COMMANDS.has(cmd)) {
    const name = ctx.positionals[0]; if (!name) return undefined; const cloud = d.cloud(); const rec = cloud.store.connection(name);
    if (rec?.provider !== "kubernetes") return undefined;
    if (cmd !== "connection:test") return notHere(cmd);
    const r = cloud.kube(name).test(); cloud.store.audit("connection.tested", { name, provider: "kubernetes", ok: r.ok });
    emit(ctx, r, r.steps.map((s) => `${s.ok ? "OK  " : "FAIL"} ${s.step.padEnd(15)} ${s.detail}`).join("\n")); return r.ok ? 0 : 1;
  }
  if (!ENV_COMMANDS.has(cmd)) return undefined;
  const envName = ctx.positionals[0]; if (!envName) return undefined;
  let e: KubeEnv; try { e = d.env(ctx, envName); } catch { return undefined; } // the SSH implementation reports the same problem in its own words
  const rec = e.cloud.store.connection(e.conn); const declKube = e.decl.connection.provider === "kubernetes";
  if (!declKube && rec?.provider !== "kubernetes") return undefined;
  if (declKube && rec && rec.provider !== "kubernetes") throw new CliError(`${e.decl.environment} declares a Kubernetes connection but "${e.conn}" is an SSH connection`);
  if (!declKube) throw new CliError(`"${e.conn}" is a Kubernetes connection but ${e.decl.environment} declares connection.provider "${e.decl.connection.provider}"`, 'Set connection: { provider: "kubernetes", credentials: "' + e.conn + '" } (see operations/servers/kubernetes)');
  if (!rec) throw new CliError(`no connection named "${e.conn}"`, "Add it with pso connection:add <name> --provider kubernetes --context <context> --namespace <namespace>");
  if (GUIDANCE[cmd]) return notHere(cmd);
  e.decl = withOrchestratorLiveness(e.root, e.decl);
  if (e.overrides.length) throw new CliError("--branch/--tag/--commit do not apply to a Kubernetes release (the images file is the release)");
  const k: KubernetesProvider = e.cloud.kube(e.conn); const app = e.decl.name; const audit = (ev: string, data: Record<string, unknown>) => e.cloud.store.audit(ev, { connection: e.conn, provider: "kubernetes", ...data });
  const follow = (line: string): void => { if (!json(ctx)) ctx.print(line); };

  switch (cmd) {
    case "environment:inspect": {
      const i = k.inspect();
      emit(ctx, i, [`Kubernetes ${i.server ?? "?"} (kubectl ${i.client}), context ${i.context}, namespace ${i.namespace}`, `applications managed by PSO: ${i.apps.map((a) => `${a.app}@${a.release ?? "-"} [${a.services.join(", ")}]`).join("; ") || "none"}`, `objects in the namespace not managed by PSO (left alone): ${i.unmanaged.join(", ") || "none"}`, `trusted signers: ${i.trustedSigners}`, `permissions: ${i.missingPermissions.length ? `MISSING ${i.missingPermissions.join(", ")}` : "complete"}${i.clusterAdmin ? "; WARNING: cluster administrator identity (a namespace Role is enough)" : ""}`].join("\n"));
      return i.missingPermissions.length ? 1 : 0;
    }
    case "environment:plan": {
      const ns = k.target.namespace; const text = rbacManifests(ns, { kind: "User", name: "CHANGE_ME (the user of your kubeconfig context, or a ServiceAccount)" }, { kind: "User", name: "CHANGE_ME (the namespace administrator who manages trusted signers)" });
      const missing = k.missingPermissions();
      emit(ctx, { namespace: ns, missingPermissions: missing, manifests: text }, `${missing.length ? `this identity still lacks in ${ns}: ${missing.join(", ")}` : `this identity already has every permission PSO needs in ${ns}`}\n\nRole and RoleBindings for an administrator to apply (review them; PSO never applies RBAC):\n${text}`);
      return 0;
    }
    case "environment:secret": {
      if (ctx.flags["list"] === true) { const l = k.secretList(); emit(ctx, l, l.map((s) => `${s.name.padEnd(28)} Secret ${s.object}`).join("\n") || "no secrets"); return 0; }
      const name = ctx.positionals[1]; if (!name) throw new CliError("Missing secret name");
      if (ctx.flags["remove"] === true) { const r = k.secretRemove(name); audit("secret.removed", { name }); emit(ctx, r, `secret ${name} removed`); return 0; }
      const value = await d.secret(`Value of ${name}: `); const r = k.secretSet(name, value); audit("secret.set", { name, object: r.object });
      emit(ctx, r, `secret ${name} stored as the Kubernetes Secret ${r.object} in ${k.target.namespace}; it is not shown again`); return 0;
    }
    case "release:sign": {
      const signer = str(ctx.flags["signer"]); const seq = Number(str(ctx.flags["sequence"])); if (!signer) throw new CliError("--signer <name> is required"); if (!Number.isInteger(seq)) throw new CliError("--sequence <n> is required (greater than the last signed release of this application)");
      if (ctx.flags["artifact"] !== undefined || ctx.flags["path"] !== undefined) throw new CliError("--artifact and --path do not apply to a Kubernetes release: the images file named by the declaration is what is signed");
      const images = loadImages(e.root, e.decl); const manifest = kubeManifest(app, images, seq); const signed = e.cloud.signRelease(signer, manifest);
      const out = str(ctx.flags["out"]) ?? join(e.root, `${app}.release.signed.json`); mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(signed, null, 2));
      emit(ctx, { file: out, manifest, keyId: signed.signatures[0]!.keyId }, `signed ${app} sequence ${seq} (images file ${e.decl.source.provider === "artifact" ? e.decl.source.path : "?"}, sha256 ${images.sha256.slice(0, 16)}…)\n  wrote ${out}\n  plan it with: pso release:plan ${e.decl.environment} --signed ${out}`); return 0;
    }
    case "release:verify": {
      const f = str(ctx.flags["signed"]); if (!f) throw new CliError("--signed <file> is required");
      const r = k.verify(app, loadImages(e.root, e.decl), signedFrom(ctx)); emit(ctx, r, `authenticity: ${r.authenticity}\nintegrity:    ${r.integrity}\n${r.reasons.map((x) => "  - " + x).join("\n")}\n(checked against the trust store of namespace ${k.target.namespace})`); return r.authenticity === "verified" ? 0 : 1;
    }
    case "trust:list": { const l = k.trustList(); emit(ctx, l, l.map((s) => `${s.revokedAt ? "revoked " : "trusted "} ${s.name.padEnd(22)} ${s.keyId}${s.apps ? `  apps ${s.apps.join(",")}` : ""}${s.notAfter ? `  until ${s.notAfter}` : ""}${s.revokedReason ? `  (${s.revokedReason})` : ""}`).join("\n") || "no trusted signers"); return 0; }
    case "trust:add": {
      d.yes(ctx, "changing the trusted signers of an environment");
      const local = str(ctx.flags["signer"]) ? e.cloud.signers().find((s) => s.name === str(ctx.flags["signer"])) : undefined; if (str(ctx.flags["signer"]) && !local) throw new CliError(`no signer named "${str(ctx.flags["signer"])}"`);
      const pk = str(ctx.flags["public-key-file"]); const publicKey = local?.publicKey ?? (pk ? readFileSync(pk, "utf8") : undefined); const name = str(ctx.flags["name"]) ?? local?.name;
      if (!publicKey || !name) throw new CliError("give a local signer, or a public key and a name");
      const r = k.trustAdd({ publicKey, name, ...(str(ctx.flags["apps"]) ? { apps: str(ctx.flags["apps"])!.split(",").map((x) => x.trim()) } : {}), ...(str(ctx.flags["not-after"]) ? { notAfter: str(ctx.flags["not-after"])! } : {}) });
      audit("trust.added", { keyId: r.keyId, name: r.name }); emit(ctx, r, `${e.decl.environment} (namespace ${k.target.namespace}) now trusts "${r.name}" (${r.keyId})`); return 0;
    }
    case "trust:revoke": {
      d.yes(ctx, "revoking a trusted signer"); const id = ctx.positionals[1]; if (!id) throw new CliError("Missing key id");
      const r = k.trustRevoke(id, str(ctx.flags["reason"])); audit("trust.revoked", { keyId: id }); emit(ctx, r, `signer ${id} revoked on ${e.decl.environment}`); return 0;
    }
    case "release:plan": {
      const p = k.plan(e.decl, e.root, signedFrom(ctx), e.pipeline ? { pipelineName: e.pipeline.name } : {}); audit("release.planned", { app, release: p.release, plan: p.hash, blockers: p.blockers.length });
      emit(ctx, { plan: redactValue(p) }, `${formatKubePlan(p)}\n\nplan hash: ${p.hash}`); return p.blockers.length ? 1 : 0;
    }
    case "release:deploy": {
      if (ctx.flags["approve"] === true) notHere("release:approve");
      const signed = signedFrom(ctx); let hash = str(ctx.flags["plan"]);
      if (!hash) { const p = k.plan(e.decl, e.root, signed, e.pipeline ? { pipelineName: e.pipeline.name } : {}); ctx.print(`${formatKubePlan(p)}\n`); if (p.blockers.length) return 1; hash = p.hash; }
      d.yes(ctx, `deploying ${app} to ${e.decl.environment}`);
      if (ctx.flags["no-follow"] === true) throw new CliError("--no-follow does not apply on Kubernetes: PSO waits for the rollouts (the cluster keeps reconciling if this command ends; see pso release:status)");
      const r = await k.deploy(e.decl, e.root, signed, hash, follow); audit("release.deployed", { app, deployment: r.id, release: r.release, state: r.state });
      emit(ctx, r, formatKubeDeployment(r)); return r.state === "COMPLETED" ? 0 : 1;
    }
    case "release:status": {
      if (ctx.flags["deployment"] !== undefined) throw new CliError("--deployment does not apply on Kubernetes: the cluster keeps the Deployments' revisions (see pso release:history)");
      const s = k.status(app);
      emit(ctx, s, `${app}: active ${s.active ?? "none"}  previous ${s.previous ?? "none"}  highest sequence ${s.highestSequence}  (namespace ${s.namespace})\n${s.services.map((x) => `  ${x.service.padEnd(16)} ${x.ready.padEnd(5)} release ${x.release ?? "?"}  ${x.image}\n${" ".repeat(24)}${x.conditions.join(", ")}`).join("\n") || "  no service deployed"}`); return 0;
    }
    case "release:history": {
      const h = k.history(app).slice(0, Number(str(ctx.flags["limit"]) ?? 20));
      emit(ctx, h, h.map((x) => `${x.createdAt}  ${x.service.padEnd(16)} revision ${String(x.revision).padEnd(3)} ${String(x.release).padEnd(26)} seq ${x.sequence ?? "?"}  pods ${x.replicas}${x.active ? "  ACTIVE" : ""}`).join("\n") || "no releases yet"); return 0;
    }
    case "release:rollback": {
      d.yes(ctx, "rolling back"); if (ctx.flags["no-follow"] === true) throw new CliError("--no-follow does not apply on Kubernetes: PSO waits for the rollouts");
      const r = await k.rollback(app, str(ctx.flags["to"]), follow); audit("release.rollback", { app, deployment: r.id, to: r.release, state: r.state });
      emit(ctx, r, formatKubeDeployment(r)); return r.state === "COMPLETED" ? 0 : 1;
    }
    case "release:logs": {
      if (ctx.flags["deployment"] !== undefined) throw new CliError("--deployment does not apply on Kubernetes: the logs are the pods' own (use --service)");
      const r = k.logs(app, str(ctx.flags["service"]), Number(str(ctx.flags["bytes"]) ?? 16000)); emit(ctx, r, `# ${r.source}\n${r.text}`); return 0;
    }
  }
  throw new CloudError(`internal: ${cmd} is not routed`, "INTERNAL");
}
