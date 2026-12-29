// `pso testing:install`: PSO Testing in an EXISTING project, idempotent. It adds the PSO testing library of the project's ecosystem (and the
// coverage tool `pso test --coverage` reads), keeps every compatible dependency and setting, never touches a test file, refuses an
// incompatible setup BEFORE writing anything, and re-locks with the ecosystem's own tool. --dry-run shows the plan only.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { str } from "../args.ts";
import { requireWorkspace, emit, type Command, type Ctx } from "../commands.ts";
import { relockNative } from "../commands-dispatch.ts";
import { CliError } from "../fsx.ts";
import { npmInvocation } from "../proc.ts";
import { integrationOf, isNativeRuntime } from "../runtimes/integrations.ts";
import { PSO_SDK_VERSION } from "../runtimes/sdk.ts";
import { kitDirOf, vendorPso } from "../runtimes/lifecycle.ts";
import { frameworkSpecs } from "../specs.ts";
import { vendorFramework } from "../vendor.ts";
import { selectTargets } from "./engine.ts";
import type { TestTarget } from "./adapters.ts";
import { spawnSync } from "node:child_process";

/** Test-only dependencies of each frontend framework (exact versions, as in the templates). */
export const FRONTEND_TEST_DEPS: Record<string, Record<string, string>> = {
  common: { jsdom: "31.0.1" },
  react: { "@testing-library/react": "16.3.3", "@testing-library/dom": "10.4.2" },
  vue: { "@vue/test-utils": "2.6.0" },
  angular: {},
};
/** npm overrides that come with a framework's test dependencies (as in the templates): @vue/test-utils pulls js-beautify, whose
 *  newest release still asks for glob 13 and editorconfig 3, both with published advisories (glob, minimatch). */
export const FRONTEND_TEST_OVERRIDES: Record<string, Record<string, Record<string, string>>> = {
  vue: { "js-beautify": { glob: "^14.0.6", editorconfig: "^4.0.3" } },
};
export const PYTEST_COV = "7.1.0";
export const DOTNET_COVERAGE = "18.12.0";
const NODE_TEST_SCRIPT = 'node --import @pso/testing/register --test --test-force-exit "test/**/*.test.ts"';

interface Plan { writes: Array<[string, string]>; changes: string[]; kept: string[]; after: Array<"vendor-node" | "npm-install" | "kit" | "relock"> }

const read = (f: string): string => readFileSync(f, "utf8");
const json = (f: string): Record<string, any> => JSON.parse(read(f)) as Record<string, any>;

function planNode(t: TestTarget): Plan {
  const p: Plan = { writes: [], changes: [], kept: [], after: [] };
  const file = join(t.dir, "package.json");
  if (!existsSync(file)) throw new CliError(`${t.name} has no package.json`, "PSO Testing for Node projects goes through package.json");
  const pkg = json(file);
  const all = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) } as Record<string, string>;
  // an incompatible setup is refused before anything is written
  const frontend = t.kind === "fei" || t.kind === "mei";
  if (frontend && t.framework === "react" && all["react"] && !/(^|[^\d])(18|19)\./.test(all["react"]) && !/\{\{/.test(all["react"])) throw new CliError(`${t.name} uses react ${all["react"]}`, "React Testing Library 16 (what PSO Testing uses) needs React 18 or 19");
  if (frontend && !all["typescript"]) throw new CliError(`${t.name} has no "typescript" dependency`, "@pso/testing/register compiles the project's TypeScript with the project's own compiler: add typescript to devDependencies");
  for (const other of ["jest", "vitest", "mocha", "ava"]) if (all[other]) p.kept.push(`${other} stays: your own tests keep running with it; pso test runs node:test files (test/**/*.test.ts)`);
  // @pso/testing comes the way the project's other PSO packages come: vendored (vendor/pso/*.tgz, as every frontend and a shipped
  // orchestrator) or, in a framework checkout's own scratch projects, the same kind of spec they use. Never a path on this machine
  // next to vendored packages.
  const vendored = frontend || Object.values(all).some((v) => /^file:vendor\//.test(v));
  const want: Record<string, string> = { "@pso/testing": vendored ? "0.1.0" : frameworkSpecs().testingSpec, ...(frontend ? { ...FRONTEND_TEST_DEPS["common"], ...FRONTEND_TEST_DEPS[t.framework] } : {}) };
  const dev = { ...(pkg.devDependencies ?? {}) } as Record<string, string>;
  for (const [n, v] of Object.entries(want)) {
    if (all[n] && vendored && n.startsWith("@pso/") && !/^file:vendor\//.test(all[n])) {
      // a PSO package next to vendored ones but pointing elsewhere (a path on one machine, a registry range that is not published):
      // vendoring rewrites it to the project's own vendor/pso copy
      dev[n] = all[n]; p.changes.push(`package.json: ${n} ${all[n]} -> vendored (vendor/pso)`); continue;
    }
    if (all[n]) { p.kept.push(`${n} ${all[n]} (already present)`); continue; }
    dev[n] = v; p.changes.push(`package.json: devDependencies + ${n}${vendored && n.startsWith("@pso/") ? " (vendored)" : ` ${v}`}`);
  }
  const scripts = { ...(pkg.scripts ?? {}) } as Record<string, string>;
  const testsDir = t.kind === "orchestrator" || t.kind === "service" ? "tests" : "test";
  const script = NODE_TEST_SCRIPT.replace('"test/', `"${testsDir}/`);
  if (!scripts["test"]) { scripts["test"] = script; p.changes.push(`package.json: scripts.test = ${script}`); }
  else if (scripts["test"] !== script) p.kept.push(`scripts.test stays "${scripts["test"]}" (pso test runs the PSO runner itself; npm test is yours)`);
  const overrides = { ...(pkg.overrides ?? {}) } as Record<string, unknown>;
  for (const [n, o] of Object.entries(frontend ? (FRONTEND_TEST_OVERRIDES[t.framework] ?? {}) : {})) {
    if (overrides[n]) { p.kept.push(`overrides.${n} (already present)`); continue; }
    overrides[n] = o; p.changes.push(`package.json: overrides.${n} = ${JSON.stringify(o)} (keeps a dependency of the test library on patched versions)`);
  }
  if (p.changes.length) {
    p.writes.push([file, JSON.stringify({ ...pkg, scripts, ...(Object.keys(overrides).length ? { overrides } : {}), devDependencies: Object.fromEntries(Object.entries(dev).sort(([a], [b]) => (a < b ? -1 : 1))) }, null, 2) + "\n"]);
    p.after.push(...(vendored ? (["vendor-node", "npm-install"] as const) : (["npm-install"] as const)));
  }
  if (!existsSync(join(t.dir, testsDir))) { p.writes.push([join(t.dir, testsDir, ".gitkeep"), ""]); p.changes.push(`${testsDir}/: the test directory (pso make:test writes tests here)`); }
  return p;
}

function planSpring(t: TestTarget): Plan {
  const p: Plan = { writes: [], changes: [], kept: [], after: [] };
  const file = join(t.dir, "pom.xml");
  if (!existsSync(file)) throw new CliError(`${t.name} has no pom.xml`);
  if (!existsSync(join(t.dir, process.platform === "win32" ? "mvnw.cmd" : "mvnw"))) throw new CliError(`${t.name} has no Maven Wrapper`, "pso test runs the service's own mvnw: restore it (mvn wrapper:wrapper)");
  let pom = read(file);
  if (/<artifactId>junit<\/artifactId>\s*<version>4/.test(pom) && !/junit-jupiter/.test(pom)) throw new CliError(`${t.name} uses JUnit 4 only`, "PSO test categories are JUnit 5 tags: migrate to JUnit Jupiter (spring-boot-starter-test brings it)");
  if (/<artifactId>pso-test<\/artifactId>/.test(pom)) p.kept.push("com.pso:pso-test (already present)");
  else {
    const dep = "    <dependency>\n      <groupId>com.pso</groupId>\n      <artifactId>pso-test</artifactId>\n      <scope>test</scope>\n    </dependency>\n";
    const m = /(\n\s*<\/dependencies>\s*\n\s*(?:<build>|<profiles>|<\/project>))/.exec(pom);
    if (!m) throw new CliError("pom.xml has no top-level <dependencies> section PSO can extend", "Add com.pso:pso-test (scope test) yourself");
    pom = pom.replace(m[1]!, `\n${dep.trimEnd()}${m[1]}`);
    p.writes.push([file, pom]); p.changes.push("pom.xml: + com.pso:pso-test (scope test; its version comes from the PSO BOM)");
  }
  p.kept.push(`coverage: JaCoCo is run by pso test --coverage itself (${"org.jacoco:jacoco-maven-plugin"}), no pom change`);
  return p;
}

function planDotnet(t: TestTarget): Plan {
  const p: Plan = { writes: [], changes: [], kept: [], after: [] };
  const props = join(t.dir, "Directory.Packages.props"), testsRoot = join(t.dir, "tests");
  if (!existsSync(props)) throw new CliError(`${t.name} has no Directory.Packages.props`, "PSO services use central package management; add Pso.Testing to the test project yourself");
  const projects = existsSync(testsRoot) ? readdirSync(testsRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => join(testsRoot, d.name, readdirSync(join(testsRoot, d.name)).find((f) => f.endsWith(".csproj")) ?? "")).filter((f) => f.endsWith(".csproj")) : [];
  if (!projects.length) throw new CliError(`${t.name} has no test project under tests/`, "Create one with xunit.v3 (the generated services have tests/<Name>.Tests)");
  const gj = existsSync(join(t.dir, "global.json")) ? read(join(t.dir, "global.json")) : "";
  for (const cs of projects) {
    const c = read(cs);
    if (!/xunit\.v3/.test(c)) throw new CliError(`${cs.slice(t.dir.length + 1)} does not use xunit.v3`, "The PSO adapter reads xunit.v3 reports on Microsoft.Testing.Platform (xunit 2 / VSTest is not supported by pso test)");
  }
  if (!/Microsoft\.Testing\.Platform/.test(gj)) throw new CliError("global.json does not select Microsoft.Testing.Platform for dotnet test", "Add \"test\": { \"runner\": \"Microsoft.Testing.Platform\" } to global.json (the generated services have it)");
  let pp = read(props);
  for (const [id, v] of [["Pso.Testing", PSO_SDK_VERSION], ["Microsoft.Testing.Extensions.CodeCoverage", DOTNET_COVERAGE]] as const) {
    if (new RegExp(`Include="${id.replace(/\./g, "\\.")}"`).test(pp)) { p.kept.push(`${id} (already versioned)`); continue; }
    pp = pp.replace(/(\n\s*<\/ItemGroup>)/, `\n    <PackageVersion Include="${id}" Version="${v}" />$1`);
    p.changes.push(`Directory.Packages.props: + ${id} ${v}`);
  }
  if (pp !== read(props)) p.writes.push([props, pp]);
  for (const cs of projects) {
    let c = read(cs); const before = c;
    for (const id of ["Pso.Testing", "Microsoft.Testing.Extensions.CodeCoverage"]) if (!new RegExp(`Include="${id.replace(/\./g, "\\.")}"`).test(c)) { c = c.replace(/(<PackageReference Include="xunit\.v3"\s*\/>)/, `$1\n    <PackageReference Include="${id}" />`); p.changes.push(`${cs.slice(t.dir.length + 1)}: + ${id}`); }
    if (c !== before) p.writes.push([cs, c]);
  }
  if (p.changes.length) p.after.push("kit", "relock");
  return p;
}

function planLaravel(t: TestTarget): Plan {
  const p: Plan = { writes: [], changes: [], kept: [], after: [] };
  const file = join(t.dir, "composer.json");
  if (!existsSync(file)) throw new CliError(`${t.name} has no composer.json`);
  const c = json(file);
  const phpunit = String(c["require-dev"]?.["phpunit/phpunit"] ?? "");
  if (!phpunit) throw new CliError(`${t.name} has no phpunit/phpunit in require-dev`, "pso test runs PHPUnit (Pest is not wrapped); add phpunit/phpunit ^13");
  if (/^\D*(\d+)/.exec(phpunit) && Number(/^\D*(\d+)/.exec(phpunit)![1]) < 12) throw new CliError(`${t.name} uses phpunit/phpunit ${phpunit}`, "PSO Testing needs PHPUnit 12 or newer (attributes, --log-junit, coverage)");
  if (c["require-dev"]?.["pso/testing"]) p.kept.push("pso/testing (already present)");
  else {
    c["require-dev"] = { ...c["require-dev"], "pso/testing": PSO_SDK_VERSION };
    const repos = (c["repositories"] ?? []) as Array<{ type: string; url: string }>;
    if (!repos.some((r) => r.type === "artifact" && r.url === ".pso/vendor/composer")) c["repositories"] = [...repos, { type: "artifact", url: ".pso/vendor/composer", only: ["pso/*"] }];
    p.writes.push([file, JSON.stringify(c, null, 4).replace(/\\\//g, "/") + "\n"]); p.changes.push(`composer.json: require-dev + pso/testing ${PSO_SDK_VERSION}`);
    p.after.push("kit", "relock");
  }
  const xml = join(t.dir, "phpunit.xml");
  if (existsSync(xml) && !/<source>/.test(read(xml))) { p.writes.push([xml, read(xml).replace(/(\n\s*<php>)/, "\n  <!-- coverage of pso test with coverage: the application code -->\n  <source><include><directory>app</directory></include></source>$1")]); p.changes.push("phpunit.xml: <source> app/ (coverage scope)"); }
  return p;
}

function planPython(t: TestTarget): Plan {
  const p: Plan = { writes: [], changes: [], kept: [], after: [] };
  const file = join(t.dir, "pyproject.toml");
  if (!existsSync(file)) throw new CliError(`${t.name} has no pyproject.toml`);
  let toml = read(file); const before = toml;
  const dev = /^dev\s*=\s*\[([^\]]*)\]/m.exec(toml);
  if (!dev) throw new CliError("pyproject.toml has no [dependency-groups] dev list", "Add dev = [\"pytest==9.2.0\"] under [dependency-groups] (uv)");
  if (!/"pytest[=<>~]/.test(dev[1]!)) throw new CliError("the dev dependencies have no pytest", "pso test runs pytest: add it to the dev group");
  const add = [...(/"pso-testing[=<>~]/.test(dev[1]!) ? [] : [`"pso-testing==${PSO_SDK_VERSION}"`]), ...(/"pytest-cov[=<>~]/.test(dev[1]!) ? [] : [`"pytest-cov==${PYTEST_COV}"`])];
  if (add.length) { toml = toml.replace(dev[0], `dev = [${add.join(", ")}, ${dev[1]!.trim()}]`); p.changes.push(`pyproject.toml: dev + ${add.join(", ")}`); }
  else p.kept.push("pso-testing and pytest-cov (already present)");
  if (!/^pso-testing\s*=/m.test(toml)) {
    if (!/^\[tool\.uv\.sources\]/m.test(toml)) toml += "\n[tool.uv.sources]\n";
    toml = toml.replace(/^\[tool\.uv\.sources\]\s*\n/m, (m) => `${m}pso-testing = { path = ".pso/vendor/python/pso_testing-${PSO_SDK_VERSION}-py3-none-any.whl" }\n`);
    p.changes.push("pyproject.toml: [tool.uv.sources] pso-testing (the PSO kit wheel)");
  }
  if (toml !== before) { p.writes.push([file, toml]); p.after.push("kit", "relock"); }
  return p;
}

/** Rust: pso-testing (from the PSO kit, as a path dependency) and tokio for async tests, in [dev-dependencies]. */
function planRust(t: TestTarget): Plan {
  const p: Plan = { writes: [], changes: [], kept: [], after: [] };
  const file = join(t.dir, "Cargo.toml");
  if (!existsSync(file)) throw new CliError(`${t.name} has no Cargo.toml`);
  let toml = read(file); const before = toml;
  const add: string[] = [];
  if (!/^pso-testing\s*=/m.test(toml)) add.push('pso-testing = { path = ".pso/vendor/cargo/crates/pso-testing" }');
  // a tokio in [dependencies] serves the tests too
  if (!/^tokio\s*=/m.test(toml)) add.push('tokio = { version = "1.55", features = ["rt-multi-thread", "macros"] }');
  if (!add.length) { p.kept.push("pso-testing (already present)"); return p; }
  if (!/^\[dev-dependencies\]/m.test(toml)) toml = `${toml.replace(/\s*$/, "")}\n\n[dev-dependencies]\n`;
  toml = toml.replace(/^\[dev-dependencies\][^\n]*\n/m, (m) => `${m}${add.join("\n")}\n`);
  p.changes.push(`Cargo.toml: [dev-dependencies] + ${add.map((a) => a.split(" ")[0]).join(", ")}`);
  if (toml !== before) { p.writes.push([file, toml]); p.after.push("kit", "relock"); }
  return p;
}

function planFor(t: TestTarget): Plan {
  switch (t.runtime) {
    case "spring-boot": return planSpring(t);
    case "dotnet": return planDotnet(t);
    case "laravel": return planLaravel(t);
    case "fastapi": case "django": return planPython(t);
    case "rust": return planRust(t);
    default: return planNode(t);
  }
}

function apply(ctx: Ctx, t: TestTarget, p: Plan): string[] {
  const notes: string[] = [];
  for (const [f, c] of p.writes) { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, c); }
  if (p.after.includes("kit") && isNativeRuntime(t.runtime)) { const integ = integrationOf(t.runtime); vendorPso(t.dir, integ); notes.push(`PSO development kit -> ${kitDirOf(integ)}`); }
  if (p.after.includes("relock")) relockNative(ctx, t.dir, t.runtime as never, notes);
  if (p.after.includes("vendor-node")) { const v = vendorFramework(t.dir); notes.push(`vendored ${v.packages.length} framework package(s) into vendor/pso`); }
  if (p.after.includes("npm-install") && ctx.flags["no-install"] !== true) {
    const vendored = existsSync(join(t.dir, "vendor", "pso")) ? readdirSync(join(t.dir, "vendor", "pso")).filter((f) => f.endsWith(".tgz")).map((f) => `./vendor/pso/${f}`) : [];
    const inv = npmInvocation("npm", ["install", "--no-audit", "--no-fund", ...vendored]);
    const r = spawnSync(inv.command, inv.args, { cwd: t.dir, encoding: "utf8", windowsHide: true, timeout: 600_000 });
    notes.push(r.status === 0 ? "npm install: package-lock.json updated" : `warning: npm install failed (${(r.stderr || r.stdout).split("\n").filter(Boolean).slice(-2).join(" ")}); run it in the project`);
  }
  return notes;
}

export const INSTALL_TESTING_COMMANDS: Record<string, Command> = {
  "testing:install": {
    usage: "pso testing:install [--service name] [--orchestrator name] [--fei name] [--mei name] [--all] [--dry-run] [--no-install] [--json]",
    summary: "Add PSO Testing to existing projects (library, coverage tool, test directory, runner script), idempotent; existing tests and compatible settings are kept",
    next: "pso test",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const sel = { ...(str(ctx.flags["service"]) ? { service: str(ctx.flags["service"])! } : {}), ...(str(ctx.flags["orchestrator"]) ? { orchestrator: str(ctx.flags["orchestrator"])! } : {}), ...(str(ctx.flags["fei"]) ? { fei: str(ctx.flags["fei"])! } : {}), ...(str(ctx.flags["mei"]) ? { mei: str(ctx.flags["mei"])! } : {}) };
      if (!Object.keys(sel).length && ctx.flags["all"] !== true) throw new CliError("Say which project: --service, --orchestrator, --fei, --mei, or --all");
      let targets: TestTarget[];
      try { targets = selectTargets(root, config, { ...sel, all: ctx.flags["all"] === true }); } catch (e) { throw new CliError((e as Error).message, (e as { hint?: string }).hint); }
      const dry = ctx.flags["dry-run"] === true;
      // every plan first: an incompatible project stops the command before ANY file of ANY project is written
      const plans = targets.map((t) => ({ t, p: planFor(t) }));
      const out = plans.map(({ t, p }) => ({ project: t.name, kind: t.kind, runtime: t.runtime, framework: t.framework, dryRun: dry, changes: p.changes, kept: p.kept, notes: dry || !p.changes.length ? [] : apply(ctx, t, p) }));
      emit(ctx, out, out.map((o) => [`${o.project} (${o.kind}, ${o.kind === "fei" || o.kind === "mei" ? o.framework : o.runtime})`, ...(o.changes.length ? o.changes.map((c) => `  ${dry ? "[dry-run] " : ""}${c}`) : ["  already installed: nothing to change"]), ...o.kept.map((k) => `  kept: ${k}`), ...o.notes.map((n) => `  ${n}`)].join("\n")).join("\n\n"));
      return 0;
    },
  },
};
