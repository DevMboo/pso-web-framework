// PSO Testing commands: `pso test` (every project type, one canonical report), `pso test:report`, `pso test:history`.
// `pso testing:install` and `pso make:test` live in testing/install.ts and testing/generate.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ensureWorkDir } from "@pso/infra";
import { str } from "./args.ts";
import { requireWorkspace, type Command } from "./commands.ts";
import { CliError } from "./fsx.ts";
import { defaultConcurrency, runTests, selectTargets, type RunOptions } from "./testing/engine.ts";
import { REPORT_RETAIN, clearHistory, lastFailed, listRunIds, loadRun, pruneNewest, saveRun, toHtml, toJUnit } from "./testing/export.ts";
import { renderReport, useColor } from "./testing/render.ts";
import { CATEGORIES, EXIT_CODES, type Category, type TestReport } from "./testing/report.ts";
import { INSTALL_TESTING_COMMANDS } from "./testing/install.ts";
import { MAKE_TEST_COMMANDS } from "./testing/generate.ts";
import { RUST_WATCHED, watchLoop } from "./testing/watch.ts";

/** Runners that watch by themselves (`node --watch`), and those PSO watches for (it runs them again after each change). */
const NATIVE_WATCH = ["node"], PSO_WATCH: Record<string, string[]> = { rust: RUST_WATCHED };

const intFlag = (v: string | boolean | undefined, name: string, lo: number, hi: number): number | undefined => {
  const s = str(v); if (s === undefined) return undefined;
  if (!/^\d+$/.test(s) || Number(s) < lo || Number(s) > hi) throw new CliError(`Invalid --${name} "${s}"`, `Use a whole number from ${lo} to ${hi}`);
  return Number(s);
};

function categoriesOf(v: string | boolean | undefined): Category[] {
  const s = str(v); if (!s) return ["unit"];
  const list = s === "all" ? [...CATEGORIES] : s.split(",").map((x) => x.trim()).filter(Boolean);
  for (const c of list) if (!(CATEGORIES as readonly string[]).includes(c)) throw new CliError(`Unknown test type "${c}"`, `Use ${CATEGORIES.join(", ")} or all (several: --type unit,contract)`);
  return [...new Set(list)] as Category[];
}

function writeExport(root: string, r: TestReport, format: string, out?: string): string {
  const text = format === "junit" ? toJUnit(r) : format === "html" ? toHtml(r) : `${JSON.stringify(r, null, 2)}\n`;
  const file = out ? resolve(root, out) : join(ensureWorkDir(root, "testing", "reports"), `${r.id}.${format === "junit" ? "junit.xml" : format}`);
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text);
  // 0.3.1: the reports PSO keeps for itself are bounded like the run history (a report written with --out is yours and never touched)
  if (!out) pruneNewest(dirname(file), REPORT_RETAIN, /^\d{14}-[0-9a-f]{8}\./);
  return file;
}

export const TESTING_COMMANDS: Record<string, Command> = {
  test: {
    usage: "pso test [--service name] [--orchestrator name] [--fei name] [--mei name] [--all] [--type unit|contract|integration|e2e|all] [--filter pattern] [--failed] [--coverage] [--threshold-lines n] [--threshold-branches n] [--watch] [--timeout seconds] [--jobs n] [--toolchain auto|native|docker] [--report json|junit|html] [--out file] [--verbose] [--json] [--events]",
    summary: "Run the tests of every project (or the selected ones) with its native runner and report them in one PSO format. Default: unit tests only",
    next: "pso test --failed re-runs what failed; pso test:report <run> --report html exports a run",
    async run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      let targets;
      try {
        targets = selectTargets(root, config, { ...(str(ctx.flags["service"]) ? { service: str(ctx.flags["service"])! } : {}), ...(str(ctx.flags["orchestrator"]) ? { orchestrator: str(ctx.flags["orchestrator"])! } : {}), ...(str(ctx.flags["fei"]) ? { fei: str(ctx.flags["fei"])! } : {}), ...(str(ctx.flags["mei"]) ? { mei: str(ctx.flags["mei"])! } : {}), all: ctx.flags["all"] === true });
      } catch (e) { throw new CliError((e as Error).message, (e as { hint?: string }).hint); }
      const categories = categoriesOf(ctx.flags["type"]);
      const watch = ctx.flags["watch"] === true;
      if (watch && (targets.length !== 1 || categories.length !== 1)) throw new CliError("--watch runs one project and one test type", "Select it, for example: pso test --orchestrator gateway --watch");
      const psoWatch = watch ? PSO_WATCH[targets[0]!.runtime] : undefined;
      if (watch && !psoWatch && !NATIVE_WATCH.includes(targets[0]!.runtime)) throw new CliError(`--watch is not supported by the ${targets[0]!.runtime} runner`, targets[0]!.runtime === "dotnet" ? "Run `dotnet watch test` in the project" : "Run pso test again after a change, or use the continuous-testing mode of your IDE");
      let only: RunOptions["only"];
      if (ctx.flags["failed"] === true) {
        const lf = lastFailed(root);
        if (!lf) { ctx.print("No failed test in the recorded runs: nothing to re-run."); return 0; }
        only = lf.tests;
        targets = targets.filter((t) => lf.tests.has(t.name));
        if (!targets.length) { ctx.print(`The last failing run (${lf.runId}) has no failed test in the selected projects.`); return 0; }
      }
      const format = str(ctx.flags["report"]);
      if (format && !["json", "junit", "html"].includes(format)) throw new CliError(`Unknown --report "${format}"`, "Use json, junit or html");
      const tl = intFlag(ctx.flags["threshold-lines"], "threshold-lines", 0, 100), tb = intFlag(ctx.flags["threshold-branches"], "threshold-branches", 0, 100);
      if ((tl !== undefined || tb !== undefined) && ctx.flags["coverage"] !== true) throw new CliError("a coverage threshold needs --coverage");
      const json = ctx.flags["json"] === true, events = ctx.flags["events"] === true, verbose = ctx.flags["verbose"] === true;
      if (str(ctx.flags["toolchain"])) process.env["PSO_TOOLCHAIN"] = str(ctx.flags["toolchain"])!;
      const ac = new AbortController();
      const onSignal = () => ac.abort();
      process.once("SIGINT", onSignal); process.once("SIGTERM", onSignal);
      const line = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
      const retain = Number(process.env["PSO_TEST_HISTORY"] ?? 50);
      /** one run: recorded, exported and printed like any other */
      const once = async (signal: AbortSignal): Promise<TestReport> => {
        const report = await runTests(ctx, root, config, targets, {
          categories, ...(str(ctx.flags["filter"]) ? { filter: str(ctx.flags["filter"])! } : {}), ...(only ? { only } : {}), coverage: ctx.flags["coverage"] === true,
          ...(tl !== undefined || tb !== undefined ? { threshold: { ...(tl !== undefined ? { lines: tl } : {}), ...(tb !== undefined ? { branches: tb } : {}) } } : {}),
          // PSO's own watch loop runs the runner once per change; only a runner that watches by itself gets the flag
          watch: watch && !psoWatch, timeoutMs: (intFlag(ctx.flags["timeout"], "timeout", 5, 86_400) ?? 1800) * 1000, concurrency: intFlag(ctx.flags["jobs"], "jobs", 1, 16) ?? defaultConcurrency(), signal,
          ...(events ? { onEvent: line, onOutput: (project: string, text: string) => line({ type: "output", project, line: text.slice(0, 2000) }) } : verbose && !json ? { onOutput: (project: string, text: string) => process.stderr.write(`[${project}] ${text}\n`) } : {}),
        });
        saveRun(root, report, Number.isFinite(retain) && retain > 0 ? retain : 50);
        const exported = format ? writeExport(root, report, format, str(ctx.flags["out"])) : undefined;
        if (events) line({ type: "report", id: report.id, status: report.status, exitCode: EXIT_CODES[report.status], ...(exported ? { exported } : {}) });
        else if (json) ctx.print(JSON.stringify(report, null, 2));
        else {
          ctx.print(renderReport(report, { color: useColor(), verbose, cwdCommand: (p) => `pso test --${p.kind === "service" ? "service" : p.kind} ${p.project} --type ${p.category}` }));
          if (exported) ctx.print(`Report: ${exported}`);
          ctx.print(`Exit code: ${EXIT_CODES[report.status]}`);
        }
        return report;
      };
      let report: TestReport | undefined;
      try {
        if (psoWatch) {
          await watchLoop({
            dir: targets[0]!.dir, paths: psoWatch, signal: ac.signal,
            run: async (changed) => {
              if (changed.length && !json && !events) ctx.print(`\nChanged: ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ` and ${changed.length - 5} more` : ""}`);
              report = await once(ac.signal);
            },
            onWatching: (paths) => { if (events) line({ type: "watching", project: targets[0]!.name, paths }); else if (!json) ctx.print(`Watching ${paths.join(", ")} in ${targets[0]!.name}: the tests run again after each change (Ctrl+C stops)`); },
          });
        } else report = await once(ac.signal);
      } finally { process.removeListener("SIGINT", onSignal); process.removeListener("SIGTERM", onSignal); }
      return report ? EXIT_CODES[report.status] : EXIT_CODES.cancelled;
    },
  },
  "test:report": {
    usage: "pso test:report [run-id] [--report json|junit|html] [--out file] [--json]",
    summary: "Show or export a recorded test run (default: the newest)",
    run(ctx) {
      const { root } = requireWorkspace(ctx);
      const id = ctx.positionals[0] ?? listRunIds(root)[0];
      if (!id) throw new CliError("No recorded test run", "Run pso test first");
      const r = loadRun(root, id);
      if (!r) throw new CliError(`No recorded test run "${id}"`, "List them with pso test:history");
      const format = str(ctx.flags["report"]);
      if (format) { if (!["json", "junit", "html"].includes(format)) throw new CliError(`Unknown --report "${format}"`, "Use json, junit or html"); ctx.print(writeExport(root, r, format, str(ctx.flags["out"]))); return 0; }
      if (ctx.flags["json"] === true) { ctx.print(JSON.stringify(r, null, 2)); return 0; }
      ctx.print(renderReport(r, { color: useColor(), verbose: ctx.flags["verbose"] === true }));
      return 0;
    },
  },
  "test:history": {
    usage: "pso test:history [--clear] [--yes] [--json]",
    summary: "List the recorded test runs of this workspace (.infra/work/testing), or delete them",
    run(ctx) {
      const { root } = requireWorkspace(ctx);
      if (ctx.flags["clear"] === true) {
        if (ctx.flags["yes"] !== true) throw new CliError("--clear deletes the recorded runs", "Add --yes to confirm");
        ctx.print(`deleted ${clearHistory(root)} recorded run(s)`); return 0;
      }
      const runs = listRunIds(root).map((id) => loadRun(root, id)).filter((r): r is TestReport => !!r).map((r) => ({ id: r.id, startedAt: r.startedAt, status: r.status, counts: r.counts, durationMs: r.durationMs, projects: r.request.projects, categories: r.request.categories }));
      if (ctx.flags["json"] === true) { ctx.print(JSON.stringify(runs, null, 2)); return 0; }
      ctx.print(runs.length ? runs.map((r) => `${r.id}  ${r.status.padEnd(9)} ${String(r.counts.passed).padStart(4)}/${String(r.counts.total).padEnd(4)} ${r.categories.join(",").padEnd(12)} ${r.projects.join(", ")}`).join("\n") : "No recorded test run");
      return 0;
    },
  },
  ...INSTALL_TESTING_COMMANDS,
  ...MAKE_TEST_COMMANDS,
};
