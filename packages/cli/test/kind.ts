import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The disposable kind cluster and registry of the Kubernetes tests (what they need is described in cloud-kubernetes.test.ts). */
const NODE_IMAGE = "kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed";
const REGISTRY_IMAGE = "registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
export const BASE_IMAGE = "node:24-alpine";

export const sh = (cmd: string, args: string[], o: { input?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}) => spawnSync(cmd, args, { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: o.timeout ?? 600_000, ...(o.input !== undefined ? { input: o.input } : {}), env: { ...process.env, MSYS_NO_PATHCONV: "1", ...(o.env ?? {}) } });
export const must = (r: ReturnType<typeof sh>, what: string): string => { if (r.status !== 0) throw new Error(`${what} failed (${r.status}): ${r.stderr || r.stdout || r.error?.message}`); return r.stdout; };
const kindBin = process.env["PSO_KIND_BIN"];
export const reuse = process.env["PSO_K8S_E2E_REUSE"];
export const skipReason = (): string | false => {
  if (process.env["PSO_E2E_DOCKER"] === "0") return "PSO_E2E_DOCKER=0";
  if (sh("docker", ["version", "--format", "{{.Server.Version}}"]).status !== 0) return "Docker is not available";
  if (sh("kubectl", ["version", "--client", "-o", "json"]).status !== 0) return "kubectl is not on PATH";
  if (!reuse && (!kindBin || !existsSync(kindBin))) return "set PSO_KIND_BIN to a kind binary (v0.33.0) to run the Kubernetes provider against a real cluster";
  return false;
};

export class KindCluster {
  readonly id = Math.random().toString(36).slice(2, 7);
  readonly name = `pso-k8s-e2e-${this.id}`; readonly registry = `pso-k8s-e2e-${this.id}-registry`;
  readonly dir = mkdtempSync(join(tmpdir(), "pso-k8s-e2e-"));
  kubeconfig = join(this.dir, "admin.kubeconfig"); context = `kind-${this.name}`; registryHost = ""; created = false;
  async start(): Promise<void> {
    if (reuse) { const [kc, ctx, reg] = reuse.split("|"); this.kubeconfig = kc!; this.context = ctx!; this.registryHost = reg!; return; }
    const cfg = join(this.dir, "kind.yaml");
    // etcd in memory (/tmp of the node is a tmpfs): on a slow disk its writes take seconds and the control plane restarts in the middle of a test
    writeFileSync(cfg, "kind: Cluster\napiVersion: kind.x-k8s.io/v1alpha4\nkubeadmConfigPatches:\n- |-\n  kind: ClusterConfiguration\n  etcd:\n    local:\n      dataDir: /tmp/etcd\ncontainerdConfigPatches:\n- |-\n  [plugins.\"io.containerd.cri.v1.images\".registry]\n    config_path = \"/etc/containerd/certs.d\"\n");
    this.created = true;
    must(sh(kindBin!, ["create", "cluster", "--name", this.name, "--image", NODE_IMAGE, "--config", cfg, "--kubeconfig", this.kubeconfig, "--wait", "180s"], { timeout: 900_000 }), "kind create cluster");
    // a FIXED loopback port: with Docker Desktop an ephemeral published port is not the same inside the engine's VM, where `docker push` runs
    const port = await new Promise<number>((res) => { const srv = createServer(); srv.listen(0, "127.0.0.1", () => { const a = srv.address() as AddressInfo; srv.close(() => res(a.port)); }); });
    must(sh("docker", ["run", "-d", "--restart=no", "--name", this.registry, "--network", "kind", "-p", `127.0.0.1:${port}:5000`, REGISTRY_IMAGE]), "registry");
    this.registryHost = `localhost:${port}`;
    for (let i = 0; ; i++) { // the published port answers a moment after the container starts
      try { if ((await fetch(`http://127.0.0.1:${port}/v2/`)).ok) break; } catch { /* not yet */ }
      if (i > 60) throw new Error(`the registry at ${this.registryHost} never answered`);
      await new Promise((r) => setTimeout(r, 500));
    }
    must(sh("docker", ["exec", `${this.name}-control-plane`, "sh", "-c", `mkdir -p /etc/containerd/certs.d/${this.registryHost} && printf '[host."http://${this.registry}:5000"]\\n' > /etc/containerd/certs.d/${this.registryHost}/hosts.toml`]), "registry mirror");
  }
  kubectl(args: string[], input?: string): string { return must(sh("kubectl", ["--kubeconfig", this.kubeconfig, "--context", this.context, ...args], input !== undefined ? { input } : {}), `kubectl ${args.slice(0, 3).join(" ")}`); }
  try(args: string[]): ReturnType<typeof sh> { return sh("kubectl", ["--kubeconfig", this.kubeconfig, "--context", this.context, ...args]); }
  stop(): void {
    if (this.created) { sh(kindBin!, ["delete", "cluster", "--name", this.name, "--kubeconfig", this.kubeconfig], { timeout: 300_000 }); sh("docker", ["rm", "-f", this.registry]); }
    rmSync(this.dir, { recursive: true, force: true });
  }
}
