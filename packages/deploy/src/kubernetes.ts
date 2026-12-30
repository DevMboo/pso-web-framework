import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { CloudError } from "./client.ts";
import { canonical, fingerprint, sha256 } from "./crypto.ts";
import { FILES_DIR, secretObjectName, servicesOf, type DeploymentDecl, type ServiceDecl } from "./declare.ts";
import { redactText, redactValue, registerSecret } from "./redact.ts";
import { verifySigned, type Provenance, type ReleaseManifest, type SignedManifest, type TrustedSigner } from "./signing.ts";

/**
 * The Kubernetes connection provider: PSO deploys signed releases to a cluster the user ALREADY HAS, through the user's own kubeconfig context.
 *
 * It talks to the API server only through `kubectl` (the one on PATH, or the file named by PSO_KUBECTL): no new dependency, the user's
 * authentication plug-ins (exec credentials, OIDC, cloud CLIs) keep working, and PSO never reads, copies or writes the kubeconfig or a token.
 * Every write is a server-side apply with the field manager `pso`, without `--force-conflicts`: a field another manager owns is a conflict,
 * reported, never taken over. Every object PSO creates carries `app.kubernetes.io/managed-by=pso`; an object of the same name without that
 * label is refused, and PSO never creates, changes or deletes a namespace, an RBAC object or anything cluster-scoped.
 *
 * There is no agent in a cluster. The trust store (signers allowed to release) is a ConfigMap `pso-trust` in the namespace that only a
 * namespace administrator may change (see `rbacManifests`); the release history is the Deployments' ReplicaSet revisions, annotated with the
 * release, its sequence and its signer. The signature is verified by PSO before anything is applied: a principal who can write Deployments in
 * the namespace can still bypass PSO with kubectl directly. Making signatures binding inside the cluster needs an admission policy, which PSO
 * does not provide.
 */

export const MANAGED_BY = "app.kubernetes.io/managed-by";
export const PART_OF = "app.kubernetes.io/part-of";
export const NAME = "app.kubernetes.io/name";
const P = "pso.devmboo.github.io";
export const ANN = { release: `${P}/release`, sequence: `${P}/sequence`, signer: `${P}/signer`, manifest: `${P}/manifest-sha256`, highest: `${P}/highest-sequence`, environment: `${P}/environment`, secret: `${P}/secret-name`, rolledBackFrom: `${P}/rolled-back-from`, knownGood: `${P}/known-good` } as const;
export const TRUST_CONFIGMAP = "pso-trust";
export const FIELD_MANAGER = "pso";
export const MIN_KUBECTL_MINOR = 27;

export interface KubeTarget { context: string; namespace: string; kubeconfig?: string }
export interface KubeResult { status: number; stdout: string; stderr: string }
export type KubeRunner = (args: string[], o?: { input?: string; timeoutMs?: number }) => KubeResult;
export type KubeObject = { apiVersion: string; kind: string; metadata: { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; [k: string]: unknown }; [k: string]: unknown };

export const CONTEXT_NAME = /^[A-Za-z0-9._@:/-]{1,253}$/;
export const NAMESPACE_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
/** An image reference pinned to a digest (optionally with a tag for humans): the cluster pulls exactly these bytes. */
export const DIGEST_REF = /^(?:[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d{1,5})?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?@sha256:[0-9a-f]{64}$/;

export function validateTarget(t: KubeTarget): string | undefined {
  if (!CONTEXT_NAME.test(t.context)) return "--context is the name of a context in your kubeconfig (letters, digits . _ @ : / -)";
  if (!NAMESPACE_NAME.test(t.namespace)) return "--namespace is a Kubernetes namespace name (lower-case letters, digits and -, up to 63 characters)";
  if (t.namespace.startsWith("kube-") || t.namespace === "default") return `PSO does not deploy into the "${t.namespace}" namespace: ask your cluster administrator for a namespace of its own`;
  if (t.kubeconfig !== undefined && (!isAbsolute(t.kubeconfig) || !existsSync(t.kubeconfig))) return "--kubeconfig names an existing file by absolute path (PSO only passes it to kubectl; it never reads or writes it)";
  return undefined;
}

/** Runs the configured kubectl with the connection's kubeconfig, context and namespace. Arguments never carry a secret (values go through standard input). */
export function kubectlRunner(t: KubeTarget, bin: string = process.env["PSO_KUBECTL"] || "kubectl"): KubeRunner {
  const base = [...(t.kubeconfig ? ["--kubeconfig", t.kubeconfig] : []), "--context", t.context, "--namespace", t.namespace];
  return (args, o = {}) => {
    const r = spawnSync(bin, [...base, ...args], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: o.timeoutMs ?? 90_000, ...(o.input !== undefined ? { input: o.input } : {}) });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") throw new CloudError(`kubectl was not found (looked for "${bin}")`, "NO_KUBECTL", `Install kubectl 1.${MIN_KUBECTL_MINOR} or later (https://kubernetes.io/docs/tasks/tools/) or set PSO_KUBECTL to its path`);
    if (r.error) return { status: 124, stdout: r.stdout ?? "", stderr: `kubectl did not finish: ${r.error.message}` };
    return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

/** The newest whole lines of a log within `bytes`, and a first line that says so when older ones were left out. A single line over the limit keeps its end. */
function newestLines(text: string, bytes: number, hint = ""): string {
  const b = Buffer.from(text, "utf8"); if (b.length <= bytes) return text;
  let i = b.length - bytes; const nl = b.indexOf(10, i - 1);
  if (nl >= 0 && nl < b.length - 1) i = nl + 1; else while ((b[i]! & 0xc0) === 0x80) i++; // never in the middle of a character
  return `(older lines left out: over ${bytes} bytes${hint})\n${b.subarray(i).toString("utf8")}`;
}
const firstLine = (s: string): string => redactText(s.trim().split(/\r?\n/).filter((l) => !/^\s*$/.test(l)).slice(-2).join(" | ") || "no output");
const minorOf = (v: { major?: string; minor?: string } | undefined): number => Number(String(v?.minor ?? "").replace(/\D.*$/, "")) || 0;

// ------------------------------------------------------------------ the release: a signed file of image digests
export interface ImagesFile { images: Record<string, string> }
export interface LoadedImages { file: string; sha256: string; images: Record<string, string> }

/** Reads the images file a Kubernetes declaration names (`source: { provider: "artifact", path }`). Its SHA-256 is what a release signature binds. */
export function loadImages(root: string, decl: DeploymentDecl): LoadedImages {
  if (decl.source.provider !== "artifact") throw new CloudError("a Kubernetes release is a file of image references by digest: declare source: { provider: \"artifact\", path: \"deploy/<environment>.images.json\" }", "BAD_DECLARATION");
  const file = resolve(root, decl.source.path);
  if (!existsSync(file)) throw new CloudError(`the images file ${decl.source.path} does not exist`, "NO_ARTIFACT", 'Write it after pushing your images: { "images": { "<service>": "registry.example.com/shop/api@sha256:<digest>" } }');
  const bytes = readFileSync(file); let parsed: ImagesFile;
  try { parsed = JSON.parse(bytes.toString("utf8")) as ImagesFile; } catch { throw new CloudError(`${decl.source.path} is not valid JSON`, "BAD_ARTIFACT"); }
  if (!parsed || typeof parsed !== "object" || !parsed.images || typeof parsed.images !== "object") throw new CloudError(`${decl.source.path} must be { "images": { "<service>": "<image>@sha256:<digest>" } }`, "BAD_ARTIFACT");
  const names = servicesOf(decl).map((s) => s.name); const problems: string[] = [];
  for (const n of names) { const ref = parsed.images[n]; if (typeof ref !== "string") problems.push(`no image for service "${n}"`); else if (!DIGEST_REF.test(ref)) problems.push(`the image of "${n}" is not pinned to a digest (${ref}): a tag can move after the release is signed; use <image>@sha256:<digest>`); }
  for (const k of Object.keys(parsed.images)) if (!names.includes(k)) problems.push(`"${k}" is not a service of this declaration`);
  if (decl.source.sha256 && decl.source.sha256 !== sha256(bytes)) problems.push(`the file's SHA-256 differs from source.sha256 in the declaration`);
  if (problems.length) throw new CloudError(`${decl.source.path}: ${problems.join("; ")}`, "BAD_ARTIFACT");
  return { file, sha256: sha256(bytes), images: parsed.images };
}

/** The manifest `pso release:sign` signs for a Kubernetes release: the application, the SHA-256 of the images file and the sequence. */
export function kubeManifest(app: string, images: LoadedImages, sequence: number, provenance?: ReleaseManifest["provenance"]): ReleaseManifest {
  if (!Number.isInteger(sequence) || sequence < 1) throw new CloudError("sequence is a positive integer, greater than the last signed release of this application", "BAD_REQUEST");
  return { v: 1, app, source: { kind: "artifact", sha256: images.sha256 }, sequence, createdAt: new Date().toISOString(), ...(provenance ? { provenance } : {}) };
}
export const releaseId = (sequence: number, imagesSha: string): string => `s${sequence}-${imagesSha.slice(0, 12)}`;

// ------------------------------------------------------------------ rendering (the same hardened posture as `pso deploy:init --target kubernetes`)
export { secretObjectName };
const uidOf = (s: ServiceDecl): number => (s.runtime === "node" ? 1000 : 10001);
/**
 * How long a pod keeps serving after Kubernetes decided to stop it. The cluster takes a moment to stop sending it connections, and a process
 * that closes its port at once refuses them. `sleep` runs in the container (the native `sleep` action needs Kubernetes 1.30); in an image
 * without it the hook fails and the pod stops at once. The grace period grows by the same time, so the application keeps all of its own.
 */
export const STOP_PAUSE_SECONDS = 5;
export const rolloutTimeoutOf = (s: ServiceDecl): number => Math.max(30, Math.min(3600, s.health?.timeoutSeconds ?? 300));
/** `knownGood`: the releases whose rollout completed, oldest first (a rollback returns to the newest one that is not active) */
export interface RenderMeta { release: string; sequence: number; signerKeyId: string; manifestSha256: string; highestSequence: number; knownGood: string[] }

/**
 * A kubelet presents no client certificate, so the probe of a service that requires one runs inside the container and calls the service over the
 * loopback address, like the health checks of the containers PSO generates: with `node` in a Node.js image, with `curl` in the others. It verifies the
 * certificate of the service under the name of the service. Everything is an argument (no shell).
 */
const NODE_PROBE = "const [,port,path,servername,ca,cert,key]=process.argv,r=require('fs').readFileSync,no=(m)=>{console.error(m);process.exit(1)};"
  + "require('https').get({host:'127.0.0.1',port,path,servername,headers:{host:servername},ca:r(ca),cert:r(cert),key:r(key),timeout:4000},(s)=>s.statusCode<400?process.exit(0):no('status '+s.statusCode)).on('timeout',()=>no('timeout')).on('error',(e)=>no(e.message))";
export function clientCertificateProbe(s: ServiceDecl, path: string): string[] {
  const c = s.health!.clientCertificate!, port = String(s.port);
  if (s.runtime === "node") return ["node", "-e", NODE_PROBE, port, path, s.name, c.ca, c.cert, c.key];
  return ["curl", "-q", "-fsS", "-o", "/dev/null", "--noproxy", "*", "--max-time", "4", "--cacert", c.ca, "--cert", c.cert, "--key", c.key, "--resolve", `${s.name}:${port}:127.0.0.1`, `https://${s.name}:${port}${path}`];
}

export function renderRelease(decl: DeploymentDecl, images: Record<string, string>, meta: RenderMeta, namespace: string): KubeObject[] {
  const app = decl.name; const services = servicesOf(decl); const out: KubeObject[] = [];
  const common = (svc?: string): Record<string, string> => ({ [MANAGED_BY]: "pso", [PART_OF]: app, ...(svc ? { [NAME]: svc } : {}) });
  const rolling = decl.strategy.type === "rolling";
  out.push({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: `${app}-default-deny`, namespace, labels: common(), annotations: { [ANN.environment]: decl.environment } },
    spec: { podSelector: { matchLabels: { [PART_OF]: app } }, policyTypes: ["Ingress"] } });
  for (const s of services) {
    const port = s.port as number; const readyPath = s.health?.readyPath ?? s.health?.path ?? "/health/ready"; const livePath = s.health?.path ?? readyPath;
    const env: Array<Record<string, unknown>> = [{ name: "PORT", value: String(port) }, { name: "HOST", value: "0.0.0.0" }, ...Object.entries(s.env ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ({ name, value }))];
    for (const [envName, ref] of Object.entries(s.secrets ?? {}).sort(([a], [b]) => a.localeCompare(b))) env.push({ name: envName, valueFrom: { secretKeyRef: { name: secretObjectName(ref), key: "value" } } });
    const memory = s.resources?.memoryMb ?? 512; const cpu = s.resources?.cpus;
    const timeout = rolloutTimeoutOf(s); const scheme = s.health?.scheme === "https" ? { scheme: "HTTPS" } : {};
    const probe = (path: string): object => (s.health?.clientCertificate ? { exec: { command: clientCertificateProbe(s, path) }, timeoutSeconds: 5 } : { httpGet: { path, port: "http", ...scheme } });
    const files = Object.entries(s.files ?? {}).sort(([a], [b]) => a.localeCompare(b));
    // one read-only volume with every file; the group of the pod's user may read it and nobody else
    const filesVolume = files.length ? [{ name: "files", projected: { defaultMode: 0o440, sources: files.map(([path, ref]) => ({ secret: { name: typeof ref === "string" ? secretObjectName(ref) : ref.secret, items: [{ key: typeof ref === "string" ? "value" : ref.key, path: path.slice(FILES_DIR.length + 1) }] } })) } }] : [];
    out.push({
      apiVersion: "apps/v1", kind: "Deployment",
      metadata: { name: s.name, namespace, labels: common(s.name), annotations: { [ANN.highest]: String(meta.highestSequence), [ANN.environment]: decl.environment, [ANN.knownGood]: meta.knownGood.join(",") } },
      spec: {
        replicas: s.instances ?? (rolling ? 2 : 1), revisionHistoryLimit: Math.max(2, Math.min(50, decl.strategy.retention?.keep ?? 5)), progressDeadlineSeconds: timeout,
        selector: { matchLabels: { [NAME]: s.name, [PART_OF]: app } },
        strategy: rolling ? { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } } : { type: "Recreate" },
        template: {
          metadata: { labels: common(s.name), annotations: { [ANN.release]: meta.release, [ANN.sequence]: String(meta.sequence), [ANN.signer]: meta.signerKeyId, [ANN.manifest]: meta.manifestSha256 } },
          spec: {
            automountServiceAccountToken: false, enableServiceLinks: false, terminationGracePeriodSeconds: (s.shutdownGraceSeconds ?? 30) + STOP_PAUSE_SECONDS,
            securityContext: { runAsNonRoot: true, runAsUser: uidOf(s), runAsGroup: uidOf(s), ...(files.length ? { fsGroup: uidOf(s) } : {}), seccompProfile: { type: "RuntimeDefault" } },
            containers: [{
              name: s.name, image: images[s.name], imagePullPolicy: "IfNotPresent",
              ports: [{ name: "http", containerPort: port, protocol: "TCP" }], env,
              lifecycle: { preStop: { exec: { command: ["sleep", String(STOP_PAUSE_SECONDS)] } } },
              readinessProbe: { ...probe(readyPath), periodSeconds: 5, failureThreshold: 6 },
              livenessProbe: { ...probe(livePath), initialDelaySeconds: 30, periodSeconds: 20 },
              resources: { requests: { cpu: "100m", memory: `${Math.min(256, memory)}Mi` }, limits: { memory: `${memory}Mi`, ...(cpu ? { cpu: String(cpu) } : {}) } },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
              volumeMounts: [{ name: "tmp", mountPath: "/tmp" }, ...(files.length ? [{ name: "files", mountPath: FILES_DIR, readOnly: true }] : [])],
            }],
            volumes: [{ name: "tmp", emptyDir: { sizeLimit: "64Mi" } }, ...filesVolume],
          },
        },
      },
    });
    out.push({ apiVersion: "v1", kind: "Service", metadata: { name: s.name, namespace, labels: common(s.name) },
      spec: { type: "ClusterIP", selector: { [NAME]: s.name, [PART_OF]: app }, ports: [{ name: "http", port, targetPort: "http", protocol: "TCP" }] } });
    const callers = services.filter((x) => (x.dependsOn ?? []).includes(s.name)).map((x) => x.name).sort();
    // the entry point (a service with a route) accepts traffic from anywhere on its port: put your Ingress or Gateway (and TLS) in front of it
    const ingress = s.route ? [{ ports: [{ port, protocol: "TCP" }] }] : callers.length ? [{ from: callers.map((c) => ({ podSelector: { matchLabels: { [NAME]: c, [PART_OF]: app } } })), ports: [{ port, protocol: "TCP" }] }] : [];
    out.push({ apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: `${s.name}-ingress`, namespace, labels: common(s.name) },
      spec: { podSelector: { matchLabels: { [NAME]: s.name, [PART_OF]: app } }, policyTypes: ["Ingress"], ingress } });
  }
  for (const o of out) if (o.metadata.labels?.[MANAGED_BY] !== "pso" || o.kind === "Namespace" || o.metadata.namespace !== namespace) throw new CloudError(`internal: refusing to apply ${o.kind}/${o.metadata.name}`, "INTERNAL");
  return out;
}

// ------------------------------------------------------------------ RBAC: what an administrator grants, once, per namespace
export interface RbacRule { apiGroups: string[]; resources: string[]; verbs: string[]; resourceNames?: string[] }
export const DEPLOYER_RULES: RbacRule[] = [
  { apiGroups: ["apps"], resources: ["deployments"], verbs: ["get", "list", "watch", "create", "patch"] },
  { apiGroups: ["apps"], resources: ["replicasets"], verbs: ["get", "list"] },
  { apiGroups: [""], resources: ["pods"], verbs: ["get", "list"] },
  { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
  { apiGroups: [""], resources: ["events"], verbs: ["list"] },
  { apiGroups: [""], resources: ["services"], verbs: ["get", "list", "create", "patch"] },
  { apiGroups: ["networking.k8s.io"], resources: ["networkpolicies"], verbs: ["get", "list", "create", "patch"] },
  { apiGroups: [""], resources: ["secrets"], verbs: ["get", "list", "create", "patch", "delete"] },
  { apiGroups: [""], resources: ["configmaps"], verbs: ["get"], resourceNames: [TRUST_CONFIGMAP] },
];
/** Changing the trusted signers is a separate, administrator-only grant (`create` cannot be limited to one name by RBAC; `patch` is). */
export const TRUST_ADMIN_RULES: RbacRule[] = [
  { apiGroups: [""], resources: ["configmaps"], verbs: ["create"] },
  { apiGroups: [""], resources: ["configmaps"], verbs: ["get", "patch"], resourceNames: [TRUST_CONFIGMAP] },
];
const flow = (xs: string[]): string => `[${xs.map((x) => JSON.stringify(x)).join(", ")}]`;
export function rbacManifests(namespace: string, subject: { kind: "User" | "Group" | "ServiceAccount"; name: string } = { kind: "ServiceAccount", name: "pso-deployer" }, adminSubject?: { kind: "User" | "Group" | "ServiceAccount"; name: string }): string {
  const role = (name: string, rules: RbacRule[]): string[] => ["apiVersion: rbac.authorization.k8s.io/v1", "kind: Role", "metadata:", `  name: ${name}`, `  namespace: ${namespace}`, "rules:",
    ...rules.flatMap((r) => [`  - apiGroups: ${flow(r.apiGroups)}`, `    resources: ${flow(r.resources)}`, `    verbs: ${flow(r.verbs)}`, ...(r.resourceNames ? [`    resourceNames: ${flow(r.resourceNames)}`] : [])])];
  const binding = (name: string, roleName: string, s: { kind: string; name: string }): string[] => ["apiVersion: rbac.authorization.k8s.io/v1", "kind: RoleBinding", "metadata:", `  name: ${name}`, `  namespace: ${namespace}`,
    "roleRef:", "  apiGroup: rbac.authorization.k8s.io", "  kind: Role", `  name: ${roleName}`, "subjects:", `  - kind: ${s.kind}`, `    name: ${s.name}`, ...(s.kind === "ServiceAccount" ? [`    namespace: ${namespace}`] : ["    apiGroup: rbac.authorization.k8s.io"])];
  const docs = [role("pso-deployer", DEPLOYER_RULES), binding("pso-deployer", "pso-deployer", subject), role("pso-trust-admin", TRUST_ADMIN_RULES), ...(adminSubject ? [binding("pso-trust-admin", "pso-trust-admin", adminSubject)] : [])];
  return `# Namespace-scoped permissions for PSO in "${namespace}". Apply them as a cluster or namespace administrator; PSO never creates RBAC objects.\n# PSO needs no ClusterRole and never touches cluster-scoped objects or other namespaces.\n${docs.map((d) => d.join("\n")).join("\n---\n")}\n`;
}
const ruleChecks = (rules: RbacRule[]): Array<{ resource: string; args: string[] }> => rules.flatMap((r) => r.resources.flatMap((res) => r.verbs.map((verb) => {
  const [base, sub] = res.split("/"); const full = `${base}${r.apiGroups[0] ? "." + r.apiGroups[0] : ""}${r.resourceNames ? "/" + r.resourceNames[0] : ""}`;
  return { resource: `${verb} ${sub ? `${full}/${sub}` : full}`, args: [verb, full, ...(sub ? [`--subresource=${sub}`] : [])] };
})));

// ------------------------------------------------------------------ plan and deployment shapes
export interface KubeObjectChange { kind: string; name: string; action: "create" | "update" | "unchanged"; changes: string[] }
export interface KubePlan {
  provider: "kubernetes"; hash: string; app: string; environment: string; context: string; namespace: string; server: { version: string };
  release: string; sequence: number; currentRelease: string | null; images: Record<string, string>; imagesSha256: string;
  provenance: Provenance; strategy: string; objects: KubeObjectChange[]; missingPermissions: string[];
  rollback: { eligible: boolean; to: string | null; note: string }; notApplicable: string[]; warnings: string[]; blockers: string[];
}
/** What a pod that failed wrote last, read before the rollback removes the pod. Sanitized. `previous`: the container that stopped, not the one started after it. */
export interface KubePodLog { pod: string; container: string; previous: boolean; text: string }
export interface KubeServiceOutcome { service: string; outcome: "ready" | "failed" | "unchanged" | "rolled-back" | "rollback-failed"; detail: string; log?: KubePodLog }
export interface KubeDeployment { id: string; app: string; kind: "deploy" | "rollback"; release: string; previousRelease: string | null; state: "COMPLETED" | "FAILED" | "ROLLED_BACK"; services: KubeServiceOutcome[]; error?: string; rollback?: KubeDeployment }
export interface TestStep { step: string; ok: boolean; detail: string }

const STRIP_META = ["managedFields", "resourceVersion", "generation", "uid", "creationTimestamp", "selfLink"];
function comparable(o: any): any {
  if (!o) return o; const c = JSON.parse(JSON.stringify(o)); delete c.status;
  for (const k of STRIP_META) delete c.metadata?.[k];
  if (c.metadata?.annotations) { delete c.metadata.annotations["deployment.kubernetes.io/revision"]; if (!Object.keys(c.metadata.annotations).length) delete c.metadata.annotations; }
  return c;
}
/** Field-level differences between two objects, as `path: old -> new` lines (values shortened). The objects carry no secret values. */
export function diffObjects(before: unknown, after: unknown, path = "", out: string[] = []): string[] {
  const show = (v: unknown): string => { const s = v === undefined ? "(absent)" : JSON.stringify(v); return s.length > 120 ? s.slice(0, 117) + "..." : s; };
  if (out.length > 60) return out;
  if (before && after && typeof before === "object" && typeof after === "object" && Array.isArray(before) === Array.isArray(after)) {
    if (Array.isArray(before) && Array.isArray(after)) { if (canonical(before) !== canonical(after)) { if (before.length === after.length) before.forEach((b, i) => diffObjects(b, (after as unknown[])[i], `${path}[${i}]`, out)); else out.push(`${path}: ${show(before)} -> ${show(after)}`); } return out; }
    const keys = [...new Set([...Object.keys(before as object), ...Object.keys(after as object)])].sort();
    for (const k of keys) diffObjects((before as Record<string, unknown>)[k], (after as Record<string, unknown>)[k], path ? `${path}.${k}` : k, out);
    return out;
  }
  if (canonical(before) !== canonical(after)) out.push(`${path}: ${show(before)} -> ${show(after)}`);
  return out;
}

const KIND_RESOURCE: Record<string, string> = { Deployment: "deployments.apps", Service: "services", NetworkPolicy: "networkpolicies.networking.k8s.io", Secret: "secrets", ConfigMap: "configmaps" };
const FAIL_REASONS = ["CrashLoopBackOff", "ImagePullBackOff", "ErrImagePull", "InvalidImageName", "CreateContainerConfigError", "CreateContainerError", "RunContainerError"];
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class KubernetesProvider {
  readonly target: KubeTarget; private readonly run: KubeRunner;
  constructor(target: KubeTarget, run?: KubeRunner) { this.target = target; this.run = run ?? kubectlRunner(target); }

  /** kubectl, failing with a CloudError that carries the (redacted) reason. */
  kubectl(args: string[], o: { input?: string; timeoutMs?: number; what?: string } = {}): string {
    const r = this.run(args, o);
    if (r.status !== 0) throw new CloudError(`${o.what ?? `kubectl ${args[0]}`} failed: ${firstLine(r.stderr || r.stdout)}`, /forbidden/i.test(r.stderr) ? "FORBIDDEN" : /conflict/i.test(r.stderr) ? "CONFLICT" : "KUBECTL_FAILED", /forbidden/i.test(r.stderr) ? "The identity of this context lacks a permission: compare with `pso environment:plan <env>` (the Role an administrator grants)" : undefined);
    return r.stdout;
  }
  private json<T = any>(args: string[], what?: string): T { return JSON.parse(this.kubectl([...args, "-o", "json"], what ? { what } : {})) as T; }
  /** One object, or undefined when it does not exist. */
  getObject(kind: string, name: string): any | undefined {
    const r = this.run(["get", KIND_RESOURCE[kind] ?? kind, name, "--ignore-not-found", "--show-managed-fields", "-o", "json"]);
    if (r.status !== 0) throw new CloudError(`reading ${kind}/${name} failed: ${firstLine(r.stderr)}`, /forbidden/i.test(r.stderr) ? "FORBIDDEN" : "KUBECTL_FAILED");
    return r.stdout.trim() ? JSON.parse(r.stdout) : undefined;
  }
  canI(verb: string, resource: string, allNamespaces = false, extra: string[] = []): boolean {
    const r = this.run(["auth", "can-i", verb, resource, ...extra, ...(allNamespaces ? ["--all-namespaces"] : [])]);
    return r.stdout.trim() === "yes";
  }
  missingPermissions(rules: RbacRule[] = DEPLOYER_RULES): string[] { return ruleChecks(rules).filter((c) => !this.canI(c.args[0]!, c.args[1]!, false, c.args.slice(2))).map((c) => c.resource); }

  versions(): { client: string; clientMinor: number; server?: string; serverMinor?: number; serverError?: string } {
    const r = this.run(["version", "-o", "json"], { timeoutMs: 30_000 });
    let v: any = {}; try { v = JSON.parse(r.stdout); } catch { /* no JSON at all */ }
    if (!v.clientVersion) throw new CloudError(`kubectl did not report its version: ${firstLine(r.stderr)}`, "NO_KUBECTL");
    return { client: v.clientVersion.gitVersion, clientMinor: minorOf(v.clientVersion), ...(v.serverVersion ? { server: v.serverVersion.gitVersion, serverMinor: minorOf(v.serverVersion) } : { serverError: firstLine(r.stderr) }) };
  }

  /** Layer by layer, read-only: kubectl, the context, the API server, the namespace, the permissions, the privilege level, the trust store. */
  test(): { ok: boolean; steps: TestStep[] } {
    const steps: TestStep[] = []; const push = (step: string, ok: boolean, detail: string): boolean => { steps.push({ step, ok, detail }); return ok; };
    let v; try { v = this.versions(); } catch (e) { push("kubectl", false, (e as Error).message); return { ok: false, steps }; }
    if (!push("kubectl", v.clientMinor >= MIN_KUBECTL_MINOR, `client ${v.client}${v.clientMinor >= MIN_KUBECTL_MINOR ? "" : ` is older than 1.${MIN_KUBECTL_MINOR}: upgrade kubectl`}`)) return { ok: false, steps };
    const ctx = this.run(["config", "get-contexts", "-o", "name"]);
    if (!push("context", ctx.status === 0 && ctx.stdout.split(/\r?\n/).includes(this.target.context), ctx.status === 0 && ctx.stdout.split(/\r?\n/).includes(this.target.context) ? `context "${this.target.context}" found${this.target.kubeconfig ? ` in ${this.target.kubeconfig}` : " in your kubeconfig"} (PSO reads only the context names)` : `context "${this.target.context}" is not in ${this.target.kubeconfig ?? "your kubeconfig"}`)) return { ok: false, steps };
    if (!push("api-server", !!v.server, v.server ? `Kubernetes ${v.server} answered${v.serverMinor !== undefined && Math.abs(v.serverMinor - v.clientMinor) > 1 ? `; WARNING: kubectl ${v.client} is more than one minor version away from the server (outside kubectl's supported skew)` : ""}` : `the API server did not answer: ${v.serverError}`)) return { ok: false, steps };
    const ns = this.run(["get", "namespace", this.target.namespace, "-o", "name"]);
    if (ns.status === 0) push("namespace", true, `namespace ${this.target.namespace} exists`);
    else if (/forbidden/i.test(ns.stderr)) push("namespace", true, `namespace ${this.target.namespace}: not readable with this identity (expected with a namespace Role); its existence is checked when a release is applied`);
    else { push("namespace", false, `namespace ${this.target.namespace} does not exist: PSO never creates namespaces, ask your cluster administrator`); return { ok: false, steps }; }
    const missing = this.missingPermissions();
    push("permissions", missing.length === 0, missing.length ? `missing in ${this.target.namespace}: ${missing.join(", ")}. Show the Role to grant with \`pso environment:plan <env>\`` : `every permission PSO needs in ${this.target.namespace} is granted (verified with kubectl auth can-i)`);
    const admin = this.canI("*", "*", true);
    push("privilege", true, admin ? "WARNING: this identity is a cluster administrator; PSO needs only the namespace Role (`pso environment:plan <env>`): prefer a narrower identity" : "not a cluster administrator (good: PSO needs only the namespace Role)");
    try { const t = this.trustList(); push("trust", true, t.length ? `${t.filter((x) => !x.revokedAt).length} trusted signer(s) in ConfigMap ${TRUST_CONFIGMAP}` : `no trusted signer yet: releases are refused until an administrator runs \`pso trust:add <env> --signer <name> --yes\``); }
    catch (e) { push("trust", false, (e as Error).message); }
    return { ok: steps.every((s) => s.ok), steps };
  }

  // ------------------------------------------------------------ trust store (ConfigMap pso-trust; administrators only)
  trustList(): TrustedSigner[] {
    const cm = this.getObject("ConfigMap", TRUST_CONFIGMAP); if (!cm) return [];
    if (cm.metadata?.labels?.[MANAGED_BY] !== "pso") throw new CloudError(`ConfigMap ${TRUST_CONFIGMAP} exists but is not managed by PSO: it is not used as a trust store`, "NOT_MANAGED");
    try { return JSON.parse(cm.data?.["signers.json"] ?? "[]") as TrustedSigner[]; } catch { throw new CloudError(`ConfigMap ${TRUST_CONFIGMAP} is damaged (signers.json is not JSON)`, "BAD_TRUST"); }
  }
  private trustSave(list: TrustedSigner[]): void {
    const obj: KubeObject = { apiVersion: "v1", kind: "ConfigMap", metadata: { name: TRUST_CONFIGMAP, namespace: this.target.namespace, labels: { [MANAGED_BY]: "pso" } }, data: { "signers.json": JSON.stringify(list, null, 2) } };
    this.kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-", "-o", "name"], { input: JSON.stringify(obj), what: `writing ConfigMap ${TRUST_CONFIGMAP}` });
  }
  trustAdd(o: { publicKey: string; name: string; apps?: string[]; notAfter?: string }): { keyId: string; name: string } {
    const keyId = fingerprint(o.publicKey); const list = this.trustList();
    const old = list.find((s) => s.keyId === keyId);
    if (old?.revokedAt) throw new CloudError("this key was revoked on this environment and is never trusted again: generate a new signer", "REVOKED");
    const rec: TrustedSigner = { keyId, name: o.name, publicKey: o.publicKey, addedAt: new Date().toISOString(), addedBy: `${userInfo().username}@pso`, ...(o.apps ? { apps: o.apps } : {}), ...(o.notAfter ? { notAfter: o.notAfter } : {}) };
    this.trustSave([...list.filter((s) => s.keyId !== keyId), rec]); return { keyId, name: o.name };
  }
  trustRevoke(keyId: string, reason?: string): { revoked: string } {
    const list = this.trustList(); const s = list.find((x) => x.keyId === keyId); if (!s) throw new CloudError(`no trusted signer ${keyId}`, "NOT_FOUND");
    s.revokedAt = new Date().toISOString(); if (reason) s.revokedReason = reason; this.trustSave(list); return { revoked: keyId };
  }
  verify(app: string, images: LoadedImages, signed: SignedManifest | undefined): Provenance { return verifySigned(signed, this.trustList(), { app, source: { kind: "artifact", sha256: images.sha256 } }); }

  // ------------------------------------------------------------ the application's objects as the cluster holds them
  appDeployments(app: string): any[] { return (this.json<{ items: any[] }>(["get", "deployments.apps", "-l", `${MANAGED_BY}=pso,${PART_OF}=${app}`]).items ?? []).sort((a, b) => a.metadata.name.localeCompare(b.metadata.name)); }
  replicaSetsOf(dep: any): any[] {
    const all = this.json<{ items: any[] }>(["get", "replicasets.apps", "-l", `${NAME}=${dep.metadata.name},${PART_OF}=${dep.metadata.labels?.[PART_OF]}`]).items ?? [];
    return all.filter((rs) => (rs.metadata.ownerReferences ?? []).some((r: any) => r.uid === dep.metadata.uid)).sort((a, b) => Number(b.metadata.annotations?.["deployment.kubernetes.io/revision"] ?? 0) - Number(a.metadata.annotations?.["deployment.kubernetes.io/revision"] ?? 0));
  }
  private currentReleaseOf(deps: any[]): string | null { const r = deps.map((d) => d.spec?.template?.metadata?.annotations?.[ANN.release]).filter(Boolean) as string[]; return r.length ? r.sort((a, b) => r.filter((x) => x === b).length - r.filter((x) => x === a).length)[0]! : null; }
  private highestOf(deps: any[]): number { return Math.max(0, ...deps.map((d) => Number(d.metadata?.annotations?.[ANN.highest] ?? 0)), ...deps.map((d) => Number(d.spec?.template?.metadata?.annotations?.[ANN.sequence] ?? 0))); }
  knownGoodOf(deps: any[]): string[] { return String(deps[0]?.metadata?.annotations?.[ANN.knownGood] ?? "").split(",").filter(Boolean); }
  private kept(deps: any[], release: string): boolean { return deps.every((d) => d.spec?.template?.metadata?.annotations?.[ANN.release] === release || this.replicaSetsOf(d).some((rs) => rs.spec?.template?.metadata?.annotations?.[ANN.release] === release)); }
  /**
   * The release a rollback returns to: the newest release whose rollout COMPLETED (known-good), other than the active one, that every Deployment still keeps
   * as a ReplicaSet. A release that failed and was rolled back is never chosen. Without that record, the newest kept revision with another release.
   */
  previousRelease(deps: any[]): string | null {
    const current = this.currentReleaseOf(deps); const kg = this.knownGoodOf(deps);
    for (let i = kg.length - 1; i >= 0; i--) if (kg[i] !== current && this.kept(deps, kg[i]!)) return kg[i]!;
    if (kg.length) return null;
    const seen: Array<{ release: string; at: string }> = [];
    for (const d of deps) for (const rs of this.replicaSetsOf(d)) { const rel = rs.spec?.template?.metadata?.annotations?.[ANN.release]; if (rel && rel !== current) seen.push({ release: rel, at: rs.metadata.creationTimestamp }); }
    return seen.sort((a, b) => b.at.localeCompare(a.at))[0]?.release ?? null;
  }

  /** Read-only plan: verification of the release, ownership of every object, permissions, and the exact field-level difference (server-side dry run). */
  plan(decl: DeploymentDecl, root: string, signed: SignedManifest | undefined, o: { pipelineName?: string } = {}): KubePlan {
    const blockers: string[] = []; const warnings: string[] = []; const app = decl.name;
    const images = loadImages(root, decl);
    const v = this.versions(); if (!v.server) throw new CloudError(`the API server of context "${this.target.context}" did not answer: ${v.serverError}`, "UNREACHABLE");
    const trust = this.trustList(); const provenance = verifySigned(signed, trust, { app, source: { kind: "artifact", sha256: images.sha256 } });
    if (provenance.authenticity !== "verified") blockers.push(`the release is not authentic (${provenance.authenticity}): ${provenance.reasons.join("; ")}. Kubernetes releases are always signed: pso release:sign <env> --signer <name> --sequence <n>, and an administrator trusts the signer with pso trust:add`);
    const m = signed ? (JSON.parse(signed.manifest) as ReleaseManifest) : undefined; const sequence = m?.sequence ?? 0;
    const deps = this.appDeployments(app); const highest = this.highestOf(deps); const currentRelease = this.currentReleaseOf(deps);
    if (provenance.authenticity === "verified" && sequence <= highest) blockers.push(`sequence ${sequence} is not greater than ${highest}, the highest this application has run: a replay or a downgrade is refused (to go back, use pso release:rollback)`);
    const release = releaseId(sequence, images.sha256);
    const knownGood = this.knownGoodOf(deps);
    const rendered = renderRelease(decl, images.images, { release, sequence, signerKeyId: provenance.signer?.keyId ?? "", manifestSha256: provenance.manifestHash ?? "", highestSequence: Math.max(highest, sequence), knownGood }, this.target.namespace);
    // ownership: PSO never takes over an object it did not create, nor one of another application
    for (const obj of rendered) {
      const live = this.getObject(obj.kind, obj.metadata.name);
      if (!live) continue;
      if (live.metadata?.labels?.[MANAGED_BY] !== "pso") blockers.push(`${obj.kind}/${obj.metadata.name} already exists in ${this.target.namespace} and is not managed by PSO (no label ${MANAGED_BY}=pso): PSO never takes over objects it did not create. Rename the service or remove that object yourself`);
      else if (live.metadata?.labels?.[PART_OF] !== app) blockers.push(`${obj.kind}/${obj.metadata.name} belongs to the PSO application "${live.metadata?.labels?.[PART_OF]}", not to ${app}`);
    }
    for (const s of servicesOf(decl)) for (const ref of new Set([...Object.values(s.secrets ?? {}), ...Object.values(s.files ?? {}).filter((r) => typeof r === "string")])) {
      const sec = this.getObject("Secret", secretObjectName(ref));
      if (!sec) blockers.push(`secret "${ref}" (Secret ${secretObjectName(ref)}) does not exist: store it with pso environment:secret ${decl.environment} ${ref}`);
      else if (sec.metadata?.labels?.[MANAGED_BY] !== "pso") blockers.push(`Secret ${secretObjectName(ref)} is not managed by PSO`);
    }
    // Secrets of other tools (cert-manager): only their names, type and keys are looked at
    const outside = new Map<string, Set<string>>();
    for (const s of servicesOf(decl)) for (const ref of Object.values(s.files ?? {})) if (typeof ref !== "string") outside.set(ref.secret, (outside.get(ref.secret) ?? new Set()).add(ref.key));
    for (const [name, keys] of outside) {
      const sec = this.getObject("Secret", name), has = Object.keys(sec?.data ?? {}).filter((k) => sec.data[k]);
      if (!sec) { blockers.push(`Secret ${name} does not exist in namespace ${this.target.namespace}: the tool that keeps it creates it (for cert-manager, look at the Certificate: kubectl describe certificate)`); continue; }
      if (sec.type === "kubernetes.io/service-account-token") { blockers.push(`Secret ${name} is the token of a service account: PSO gives no pod access to the cluster`); continue; }
      for (const k of keys) if (!has.includes(k)) blockers.push(`Secret ${name} has no ${k}${has.length ? ` (it has ${has.sort().join(", ")})` : " (it is empty)"}`);
    }
    const missing = this.missingPermissions(); if (missing.length) blockers.push(`missing permissions in ${this.target.namespace}: ${missing.join(", ")} (see pso environment:plan ${decl.environment})`);
    const objects: KubeObjectChange[] = [];
    if (!blockers.length) {
      const r = this.run(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "--dry-run=server", "-f", "-", "-o", "json"], { input: JSON.stringify({ apiVersion: "v1", kind: "List", items: rendered }) });
      if (r.status !== 0) blockers.push(/conflict/i.test(r.stderr) ? `server-side apply reports a conflict: another field manager owns fields PSO would set (PSO never forces): ${firstLine(r.stderr)}` : `the server refused the release in a dry run: ${firstLine(r.stderr)}`);
      else {
        const res = JSON.parse(r.stdout); const items: any[] = res.kind === "List" ? res.items : [res];
        for (const obj of rendered) {
          const after = items.find((x) => x.kind === obj.kind && x.metadata?.name === obj.metadata.name); const live = this.getObject(obj.kind, obj.metadata.name);
          if (!live) objects.push({ kind: obj.kind, name: obj.metadata.name, action: "create", changes: [] });
          else { const ch = diffObjects(comparable(live), comparable(after)); objects.push({ kind: obj.kind, name: obj.metadata.name, action: ch.length ? "update" : "unchanged", changes: ch.map((c) => redactText(c)) }); }
        }
      }
    }
    const previous = deps.length ? (currentRelease && currentRelease !== release && knownGood.includes(currentRelease) ? currentRelease : this.previousRelease(deps)) : null;
    const notApplicable = ["pipeline stages (build, tests, scans) run in your CI before the images are pushed and signed", "nginx: traffic enters through your Ingress or Gateway, which PSO does not manage", "the PSO agent, systemd and approvals: the cluster's RBAC decides who may deploy"];
    if (o.pipelineName) warnings.push(`the pipeline declaration "${o.pipelineName}" is not used on Kubernetes: stages run in your CI`);
    if (decl.strategy.type === "recreate") warnings.push("strategy recreate: the running pods stop before the new ones start (downtime acknowledged in the declaration)");
    const body = { app, ns: this.target.namespace, ctx: this.target.context, rendered, manifest: provenance.manifestHash ?? null, currentRelease, highest };
    return { provider: "kubernetes", hash: sha256(canonical(body)), app, environment: decl.environment, context: this.target.context, namespace: this.target.namespace, server: { version: v.server },
      release, sequence, currentRelease, images: images.images, imagesSha256: images.sha256, provenance, strategy: decl.strategy.type, objects, missingPermissions: missing,
      rollback: { eligible: !!previous, to: previous, note: previous ? `the previous ReplicaSet revision of each Deployment (release ${previous}) is kept; application rollback does not undo database changes` : "first release of this application: nothing to return to" },
      notApplicable, warnings, blockers };
  }

  /** Applies exactly the plan (re-made and compared by hash), then waits for every rollout. A failed rollout is rolled back automatically unless the declaration disables it. */
  async deploy(decl: DeploymentDecl, root: string, signed: SignedManifest | undefined, planHash: string, onUpdate?: (line: string) => void): Promise<KubeDeployment> {
    const p = this.plan(decl, root, signed);
    if (p.hash !== planHash) throw new CloudError("the plan is stale: the release, the declaration or the cluster changed after it was made", "PLAN_STALE", "Make a new plan with pso release:plan and review it");
    if (p.blockers.length) throw new CloudError(`the plan has blockers:\n${p.blockers.map((b) => `  - ${b}`).join("\n")}`, "BLOCKED");
    const images = loadImages(root, decl);
    const deps = this.appDeployments(decl.name); const knownGood = this.knownGoodOf(deps);
    const meta: RenderMeta = { release: p.release, sequence: p.sequence, signerKeyId: p.provenance.signer!.keyId, manifestSha256: p.provenance.manifestHash!, highestSequence: Math.max(p.sequence, this.highestOf(deps)), knownGood };
    const rendered = renderRelease(decl, images.images, meta, this.target.namespace);
    const id = `k${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${p.release}`;
    this.kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-", "-o", "name"], { input: JSON.stringify({ apiVersion: "v1", kind: "List", items: rendered }), what: "server-side apply" });
    onUpdate?.(`applied ${rendered.length} object(s) with field manager ${FIELD_MANAGER}; waiting for the rollouts`);
    const services: KubeServiceOutcome[] = [];
    for (const s of servicesOf(decl)) { const w = await this.waitRollout(s.name, rolloutTimeoutOf(s), onUpdate); services.push({ service: s.name, outcome: w.ok ? "ready" : "failed", detail: w.detail, ...(w.log ? { log: w.log } : {}) }); }
    const failed = services.filter((s) => s.outcome === "failed");
    if (!failed.length) { // the same objects again with the release recorded as known-good: only metadata changes, the pod templates are identical (no new rollout)
      const done = renderRelease(decl, images.images, { ...meta, knownGood: [...knownGood.filter((r) => r !== p.release), p.release].slice(-20) }, this.target.namespace);
      this.kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-", "-o", "name"], { input: JSON.stringify({ apiVersion: "v1", kind: "List", items: done }), what: "recording the release as known-good" });
    }
    const result: KubeDeployment = { id, app: decl.name, kind: "deploy", release: p.release, previousRelease: p.currentRelease, state: failed.length ? "FAILED" : "COMPLETED", services };
    if (failed.length) {
      result.error = failed.map((f) => `${f.service}: ${f.detail}`).join("; ");
      if (decl.strategy.autoRollback !== false && p.rollback.to) { onUpdate?.(`rollout failed: returning to ${p.rollback.to}`); result.rollback = await this.rollback(decl.name, p.rollback.to, onUpdate); if (result.rollback.state === "COMPLETED") result.state = "ROLLED_BACK"; }
    }
    return result;
  }

  /** The last 200 lines of a container: of the run that stopped when it was restarted, because the current one may have written nothing yet. */
  private podLog(pod: any, status: any): { log?: KubePodLog } {
    const container = status?.name ?? pod.spec?.containers?.[0]?.name; if (!container) return {};
    for (const previous of (status?.restartCount ?? 0) > 0 ? [true, false] : [false]) {
      const r = this.run(["logs", `pod/${pod.metadata.name}`, "-c", container, "--tail=200", ...(previous ? ["--previous"] : [])]);
      if (r.status === 0 && r.stdout.trim()) return { log: { pod: pod.metadata.name, container, previous, text: newestLines(redactText(r.stdout.trimEnd()), 16_000) } };
    }
    return {};
  }
  /** Polls a Deployment with the conditions of `kubectl rollout status`, and stops early on a pod that cannot start (crash loop, image pull, bad config). */
  async waitRollout(name: string, timeoutSeconds: number, onUpdate?: (line: string) => void): Promise<{ ok: boolean; detail: string; log?: KubePodLog }> {
    const t0 = Date.now(); let last = "";
    for (;;) {
      const d = this.getObject("Deployment", name); if (!d) return { ok: false, detail: "the Deployment disappeared" };
      const want = d.spec?.replicas ?? 1; const st = d.status ?? {}; const rev = d.metadata?.annotations?.["deployment.kubernetes.io/revision"];
      const line = `${name}: ${st.updatedReplicas ?? 0}/${want} updated, ${st.availableReplicas ?? 0} available, ${st.replicas ?? 0} total`;
      if (line !== last) { last = line; onUpdate?.(`  ${line}`); }
      const deadline = (st.conditions ?? []).find((c: any) => c.type === "Progressing" && c.reason === "ProgressDeadlineExceeded");
      if (!deadline && (st.observedGeneration ?? 0) >= (d.metadata?.generation ?? 0) && (st.updatedReplicas ?? 0) === want && (st.replicas ?? 0) === want && (st.availableReplicas ?? 0) === want) return { ok: true, detail: `${want}/${want} ready (revision ${rev})` };
      const rs = this.replicaSetsOf(d).find((x) => x.metadata.annotations?.["deployment.kubernetes.io/revision"] === rev);
      const hash = rs?.metadata?.labels?.["pod-template-hash"]; let notReady: { log?: KubePodLog } | undefined;
      const late = !!deadline || Date.now() - t0 > timeoutSeconds * 1000;
      if (hash) {
        const pods = this.json<{ items: any[] }>(["get", "pods", "-l", `${NAME}=${name},pod-template-hash=${hash}`]).items ?? [];
        for (const pod of pods) for (const cs of pod.status?.containerStatuses ?? []) {
          const reason = cs.state?.waiting?.reason as string | undefined;
          if ((reason && FAIL_REASONS.includes(reason)) || (cs.restartCount ?? 0) >= 3) {
            return { ok: false, detail: `pod ${pod.metadata.name} cannot start: ${reason ?? "restarting"} (${cs.restartCount} restart(s))${cs.state?.waiting?.message ? `: ${redactText(String(cs.state.waiting.message)).slice(0, 200)}` : ""}`, ...this.podLog(pod, cs) };
          }
        }
        // a pod that runs and never becomes ready: only its log says why
        const waiting = late ? pods.find((x) => !x.metadata.deletionTimestamp && (x.status?.containerStatuses ?? []).some((c: any) => !c.ready)) : undefined;
        if (waiting) notReady = this.podLog(waiting, waiting.status.containerStatuses.find((c: any) => !c.ready));
      }
      if (deadline) return { ok: false, detail: `progress deadline exceeded: ${deadline.message}`, ...notReady };
      if (late) return { ok: false, detail: `not ready after ${timeoutSeconds} s (${line})`, ...notReady };
      await sleep(2000);
    }
  }

  /**
   * Returns every Deployment of the application to the kept ReplicaSet revision of a release (the previous one by default): the ReplicaSet's
   * pod template is applied with the field manager `pso`, so Kubernetes scales that same ReplicaSet back up. The release's signer must still be trusted.
   */
  async rollback(app: string, to?: string, onUpdate?: (line: string) => void): Promise<KubeDeployment> {
    const deps = this.appDeployments(app); if (!deps.length) throw new CloudError(`no Deployment of application ${app} managed by PSO in ${this.target.namespace}`, "NOT_FOUND");
    const current = this.currentReleaseOf(deps); const target = to ?? this.previousRelease(deps);
    if (!target) throw new CloudError("there is no earlier release to return to (Kubernetes keeps revisionHistoryLimit ReplicaSets per Deployment)", "NO_PREVIOUS");
    const trust = this.trustList(); const plans: Array<{ dep: any; rs: any | undefined }> = [];
    for (const d of deps) {
      const rs = this.replicaSetsOf(d).find((x) => x.spec?.template?.metadata?.annotations?.[ANN.release] === target);
      if (d.spec?.template?.metadata?.annotations?.[ANN.release] === target) { plans.push({ dep: d, rs: undefined }); continue; }
      if (!rs) throw new CloudError(`Deployment ${d.metadata.name} keeps no ReplicaSet of release ${target}: nothing was changed`, "NOT_KEPT");
      const keyId = rs.spec.template.metadata.annotations?.[ANN.signer]; const signer = trust.find((s) => s.keyId === keyId);
      if (!signer || signer.revokedAt) throw new CloudError(`release ${target} was signed by ${signer ? `${signer.name}, revoked at ${signer.revokedAt}` : "a signer this environment no longer trusts"}: it does not qualify for rollback. Nothing was changed`, "UNTRUSTED");
      plans.push({ dep: d, rs });
    }
    if (plans.every((x) => !x.rs)) throw new CloudError(`release ${target} is already active: nothing to roll back`, "NOTHING_TO_DO");
    const id = `k${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-rollback-${target}`; const services: KubeServiceOutcome[] = [];
    const knownGood = this.knownGoodOf(deps); const applied: KubeObject[] = [];
    for (const { dep, rs } of plans) {
      const template = JSON.parse(JSON.stringify(rs ? rs.spec.template : dep.spec.template)); delete template.metadata.labels?.["pod-template-hash"]; delete template.metadata.creationTimestamp;
      const obj: KubeObject = { apiVersion: "apps/v1", kind: "Deployment", metadata: { name: dep.metadata.name, namespace: this.target.namespace, labels: { ...dep.metadata.labels }, annotations: { [ANN.highest]: String(this.highestOf(deps)), [ANN.environment]: dep.metadata.annotations?.[ANN.environment] ?? "", [ANN.rolledBackFrom]: current ?? "", [ANN.knownGood]: knownGood.join(",") } },
        spec: { replicas: dep.spec.replicas, revisionHistoryLimit: dep.spec.revisionHistoryLimit, progressDeadlineSeconds: dep.spec.progressDeadlineSeconds, selector: dep.spec.selector, strategy: dep.spec.strategy, template } };
      applied.push(obj);
      if (!rs) { services.push({ service: dep.metadata.name, outcome: "unchanged", detail: `already at ${target}` }); continue; }
      this.kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-", "-o", "name"], { input: JSON.stringify(obj), what: `rollback of ${dep.metadata.name}` });
      onUpdate?.(`${dep.metadata.name}: template of ReplicaSet ${rs.metadata.name} (release ${target}) applied`);
    }
    for (const { dep, rs } of plans) if (rs) { const w = await this.waitRollout(dep.metadata.name, Math.max(60, dep.spec.progressDeadlineSeconds ?? 300), onUpdate); services.push({ service: dep.metadata.name, outcome: w.ok ? "rolled-back" : "rollback-failed", detail: w.detail, ...(w.log ? { log: w.log } : {}) }); }
    const bad = services.filter((s) => s.outcome === "rollback-failed");
    if (!bad.length) {
      const kg = [...knownGood.filter((r) => r !== target), target].slice(-20).join(",");
      for (const o of applied) o.metadata.annotations = { ...o.metadata.annotations, [ANN.knownGood]: kg };
      this.kubectl(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-", "-o", "name"], { input: JSON.stringify({ apiVersion: "v1", kind: "List", items: applied }), what: "recording the rollback" });
    }
    return { id, app, kind: "rollback", release: target, previousRelease: current, state: bad.length ? "FAILED" : "COMPLETED", services, ...(bad.length ? { error: bad.map((b) => `${b.service}: ${b.detail}`).join("; ") } : {}) };
  }

  status(app: string): { app: string; namespace: string; active: string | null; previous: string | null; highestSequence: number; services: Array<{ service: string; release: string | null; ready: string; image: string; conditions: string[] }> } {
    const deps = this.appDeployments(app);
    return { app, namespace: this.target.namespace, active: this.currentReleaseOf(deps), previous: deps.length ? this.previousRelease(deps) : null, highestSequence: this.highestOf(deps),
      services: deps.map((d) => ({ service: d.metadata.name, release: d.spec?.template?.metadata?.annotations?.[ANN.release] ?? null, ready: `${d.status?.readyReplicas ?? 0}/${d.spec?.replicas ?? 0}`, image: d.spec?.template?.spec?.containers?.[0]?.image ?? "?", conditions: (d.status?.conditions ?? []).map((c: any) => `${c.type}=${c.status}${c.reason ? ` (${c.reason})` : ""}`) })) };
  }
  history(app: string): Array<{ service: string; revision: number; release: string | null; sequence: number | null; signer: string | null; createdAt: string; replicas: number; active: boolean }> {
    const out: ReturnType<KubernetesProvider["history"]> = [];
    for (const d of this.appDeployments(app)) { const rev = d.metadata.annotations?.["deployment.kubernetes.io/revision"]; for (const rs of this.replicaSetsOf(d)) { const a = rs.spec?.template?.metadata?.annotations ?? {}; out.push({ service: d.metadata.name, revision: Number(rs.metadata.annotations?.["deployment.kubernetes.io/revision"] ?? 0), release: a[ANN.release] ?? null, sequence: a[ANN.sequence] ? Number(a[ANN.sequence]) : null, signer: a[ANN.signer] ?? null, createdAt: rs.metadata.creationTimestamp, replicas: rs.status?.replicas ?? 0, active: rs.metadata.annotations?.["deployment.kubernetes.io/revision"] === rev }); } }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.service.localeCompare(b.service));
  }
  /** The pods whose logs represent a Deployment, ready ones first, then the newest: every replica, except one that is being stopped (it keeps running for a moment after an update). */
  private logPodsOf(d: any): Array<{ target: string; title: string | null }> {
    const r = this.run(["get", "pods", "-l", `${NAME}=${d.metadata.name},${PART_OF}=${d.metadata.labels?.[PART_OF]}`, "-o", "json"]);
    const one = `deployment/${d.metadata.name}`; // kubectl chooses one pod
    if (r.status !== 0) return [{ target: one, title: `one pod only: the pods could not be listed (${firstLine(r.stderr)})` }];
    const pods = ((JSON.parse(r.stdout) as { items?: any[] }).items ?? []).filter((p) => !p.metadata.deletionTimestamp);
    if (!pods.length) return [{ target: one, title: null }];
    const ready = (p: any): boolean => (p.status?.conditions ?? []).some((c: any) => c.type === "Ready" && c.status === "True");
    return pods.sort((a, b) => Number(ready(b)) - Number(ready(a)) || String(b.metadata.creationTimestamp).localeCompare(String(a.metadata.creationTimestamp)) || String(a.metadata.name).localeCompare(String(b.metadata.name)))
      .map((p) => { const release = p.metadata.annotations?.[ANN.release]; return { target: `pod/${p.metadata.name}`, title: `${p.metadata.name} (${ready(p) ? "ready" : "not ready"}${release ? `, release ${release}` : ""})` }; });
  }
  /** The log of every pod of each service: the newest of its last 500 lines, up to `bytes` for each pod. */
  logs(app: string, service: string | undefined, bytes: number): { source: string; text: string } {
    const deps = this.appDeployments(app).filter((d) => !service || d.metadata.name === service); if (!deps.length) throw new CloudError(service ? `no service ${service} of ${app}` : `no deployed service of ${app}`, "NOT_FOUND");
    const limit = Math.max(1000, Math.min(1_000_000, bytes || 16_000)); // not kubectl's --limit-bytes: it keeps the oldest bytes
    const parts = deps.flatMap((d) => [`## ${d.metadata.name}`, ...this.logPodsOf(d).flatMap(({ target, title }) => {
      const r = this.run(["logs", target, "--all-containers", "--timestamps", "--tail=500"]);
      return [...(title ? [`### ${title}`] : []), r.status === 0 ? newestLines(redactText(r.stdout.trimEnd()), limit, ", see --bytes") || "(no output yet)" : `(no logs: ${firstLine(r.stderr)})`];
    })]);
    return { source: `kubectl logs (namespace ${this.target.namespace}, context ${this.target.context}); sanitized`, text: parts.join("\n") };
  }

  // ------------------------------------------------------------ secrets: Kubernetes Secrets owned by PSO, values only through standard input
  secretSet(ref: string, value: string): { stored: string; object: string } {
    registerSecret(value); const name = secretObjectName(ref);
    const live = this.getObject("Secret", name); if (live && live.metadata?.labels?.[MANAGED_BY] !== "pso") throw new CloudError(`Secret ${name} exists and is not managed by PSO: it is left alone`, "NOT_MANAGED");
    const obj = { apiVersion: "v1", kind: "Secret", type: "Opaque", metadata: { name, namespace: this.target.namespace, labels: { [MANAGED_BY]: "pso" }, annotations: { [ANN.secret]: ref } }, data: { value: Buffer.from(value, "utf8").toString("base64") } };
    const r = this.run(["apply", "--server-side", `--field-manager=${FIELD_MANAGER}`, "-f", "-", "-o", "name"], { input: JSON.stringify(obj) });
    if (r.status !== 0) throw new CloudError(`storing the secret failed: ${firstLine(r.stderr)}`, /forbidden/i.test(r.stderr) ? "FORBIDDEN" : "KUBECTL_FAILED");
    return { stored: ref, object: name };
  }
  secretList(): Array<{ name: string; object: string }> {
    // names only: the values are never decoded or printed
    const r = this.kubectl(["get", "secrets", "-l", `${MANAGED_BY}=pso`, "-o", `jsonpath={range .items[*]}{.metadata.name}{"\\t"}{.metadata.annotations.${ANN.secret.replace(/\./g, "\\.")}}{"\\n"}{end}`]);
    return r.split(/\r?\n/).filter(Boolean).map((l) => { const [object, name] = l.split("\t"); return { name: name || object!, object: object! }; });
  }
  secretRemove(ref: string): { removed: string } {
    const name = secretObjectName(ref); const live = this.getObject("Secret", name);
    if (!live) throw new CloudError(`no secret ${ref}`, "NOT_FOUND"); if (live.metadata?.labels?.[MANAGED_BY] !== "pso") throw new CloudError(`Secret ${name} is not managed by PSO: it is left alone`, "NOT_MANAGED");
    this.kubectl(["delete", "secret", name, "--wait=false"]); return { removed: ref };
  }

  inspect(): { context: string; namespace: string; server: string | undefined; client: string; apps: Array<{ app: string; services: string[]; release: string | null }>; unmanaged: string[]; trustedSigners: number; missingPermissions: string[]; clusterAdmin: boolean } {
    const v = this.versions(); const deps = this.json<{ items: any[] }>(["get", "deployments.apps"]).items ?? [];
    const apps = new Map<string, any[]>(); const unmanaged: string[] = [];
    for (const d of deps) { if (d.metadata.labels?.[MANAGED_BY] === "pso") { const a = d.metadata.labels?.[PART_OF] ?? "?"; apps.set(a, [...(apps.get(a) ?? []), d]); } else unmanaged.push(`Deployment/${d.metadata.name}`); }
    let trusted = 0; try { trusted = this.trustList().filter((s) => !s.revokedAt).length; } catch { /* reported by connection:test */ }
    return { context: this.target.context, namespace: this.target.namespace, server: v.server, client: v.client, apps: [...apps].map(([app, ds]) => ({ app, services: ds.map((d) => d.metadata.name), release: this.currentReleaseOf(ds) })), unmanaged, trustedSigners: trusted, missingPermissions: this.missingPermissions(), clusterAdmin: this.canI("*", "*", true) };
  }
}

/** Commands and declaration fields that belong to the SSH provider (the agent on a Linux server) and have no Kubernetes meaning. */
export const NOT_ON_KUBERNETES = "this needs the PSO agent on a Linux server (SSH connection); on Kubernetes the cluster runs the workloads, its RBAC decides who may deploy and your Ingress or Gateway receives the traffic";
export const kubeSafe = (v: unknown): unknown => redactValue(v);
