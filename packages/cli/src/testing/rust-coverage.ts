// Rust line coverage with the tools of the Rust project itself, no third-party cargo subcommand: the tests are built with rustc's
// `-C instrument-coverage` (stable) into their own target directory, each test process writes a raw profile, and the `llvm-tools`
// component of the pinned toolchain merges the profiles (`llvm-profdata merge`) and exports them as LCOV (`llvm-cov export`), the format
// PSO already reads. Branch coverage needs a nightly compiler, so it is reported as unavailable, never as 0 or 100.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Toolchain } from "../runtimes/toolchain.ts";
import { runTool } from "../runtimes/toolchain.ts";

/** Coverage builds go to their own directory: the instrumented artifacts never replace those of `cargo build` and `pso dev`. */
export const COVERAGE_TARGET_DIR = "target/pso-coverage";
/** Files that are not the project's own code: the vendored PSO kit, build output, the integration tests, the standard library. */
export const IGNORED_FILES = String.raw`[\\/](\.pso|target|tests)[\\/]|[\\/]\.?cargo[\\/](registry|git)[\\/]|[\\/]\.rustup[\\/]|[\\/]rustc[\\/]|^/rustc/`;
const LCOV_MAX_BYTES = 256 * 1024 * 1024;

/** The environment of an instrumented `cargo test`: profiles are written under the run's report directory (as the runner sees it). */
export function coverageEnv(runnerReportDir: string, mode: Toolchain["mode"]): Record<string, string> {
  const inherited = mode === "native" ? (process.env["RUSTFLAGS"] ?? "").trim() : "";
  return {
    RUSTFLAGS: [inherited, "-C instrument-coverage"].filter(Boolean).join(" "),
    LLVM_PROFILE_FILE: `${runnerReportDir}/profraw/pso-%p-%m.profraw`,
    CARGO_TARGET_DIR: COVERAGE_TARGET_DIR,
  };
}

export interface LlvmTools { profdata: string; cov: string }

/** The llvm-tools of the toolchain the project pins (rust-toolchain.toml), installed with rustup when they are missing (native only). */
export function llvmTools(tc: Toolchain, dir: string): LlvmTools | { error: string; hint: string } {
  const text = (argv: string[]): string | undefined => { const r = runTool(tc, dir, argv, { timeoutMs: 120_000 }); return r.status === 0 ? r.stdout.trim() : undefined; };
  const sysroot = text(["rustc", "--print", "sysroot"]);
  const host = /^host:\s*(\S+)$/m.exec(text(["rustc", "-vV"]) ?? "")?.[1];
  if (!sysroot || !host) return { error: "the Rust compiler of the project could not be asked for its sysroot", hint: "Check that `cargo test` works in the project" };
  const native = tc.mode === "native";
  const exe = native && process.platform === "win32" ? ".exe" : "";
  const bin = native ? join(sysroot, "lib", "rustlib", host, "bin") : `${sysroot}/lib/rustlib/${host}/bin`;
  const tools = { profdata: native ? join(bin, `llvm-profdata${exe}`) : `${bin}/llvm-profdata`, cov: native ? join(bin, `llvm-cov${exe}`) : `${bin}/llvm-cov` };
  if (native && !existsSync(tools.profdata)) {
    const r = runTool(tc, dir, ["rustup", "component", "add", "llvm-tools"], { timeoutMs: 600_000 });
    if (r.status !== 0 || !existsSync(tools.profdata)) {
      return { error: "the llvm-tools component of the Rust toolchain is missing and could not be installed", hint: "Run `rustup component add llvm-tools` in the project, then pso test --coverage again" };
    }
  }
  return tools;
}

/** The test executables of the instrumented build, from Cargo's JSON messages (the build is already done: nothing is compiled again). */
export function testExecutables(cargoJson: string): string[] {
  const out: string[] = [];
  for (const line of cargoJson.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const m = JSON.parse(line) as { reason?: string; executable?: string | null; profile?: { test?: boolean } };
      if (m.reason === "compiler-artifact" && m.profile?.test && m.executable) out.push(m.executable);
    } catch { /* a line that is not a message */ }
  }
  return [...new Set(out)];
}

/** Merges the profiles of the run and exports them as LCOV into the host report directory. */
export function collect(tc: Toolchain, dir: string, tools: LlvmTools, hostReportDir: string, runnerReportDir: string, env: Record<string, string>): { path: string } | { error: string } {
  const profiles = existsSync(join(hostReportDir, "profraw")) ? readdirSync(join(hostReportDir, "profraw")).filter((f) => f.endsWith(".profraw")).sort() : [];
  if (!profiles.length) return { error: "no test process wrote a coverage profile" };
  const built = runTool(tc, dir, ["cargo", "test", "--locked", "--no-run", "--message-format=json"], { env, timeoutMs: 600_000, maxBuffer: 64 * 1024 * 1024 });
  const executables = testExecutables(built.stdout ?? "");
  if (built.status !== 0 || !executables.length) return { error: "the instrumented test executables could not be listed" };
  const merged = `${runnerReportDir}/coverage.profdata`;
  const merge = runTool(tc, dir, [tools.profdata, "merge", "-sparse", ...profiles.map((f) => `${runnerReportDir}/profraw/${f}`), "-o", merged], { timeoutMs: 600_000 });
  if (merge.status !== 0) return { error: `llvm-profdata could not merge the profiles: ${(merge.stderr ?? "").trim().slice(0, 400)}` };
  const exported = runTool(tc, dir, [tools.cov, "export", "-format=lcov", `-instr-profile=${merged}`, `-ignore-filename-regex=${IGNORED_FILES}`, executables[0]!, ...executables.slice(1).flatMap((e) => ["-object", e])], { timeoutMs: 600_000, maxBuffer: LCOV_MAX_BYTES });
  if (exported.status !== 0 || !exported.stdout) return { error: `llvm-cov could not export the coverage: ${(exported.stderr ?? "").trim().slice(0, 400)}` };
  const path = join(hostReportDir, "lcov.info");
  writeFileSync(path, exported.stdout);
  return { path };
}
