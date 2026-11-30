import { api } from "../api.js";
import { el, icon, Badge, Button, DataTable, EmptyState, KeyValues, MetricCard, Panel, fmtTime, plural, toast } from "../ui.js";
import { Page, CommandHint, StackedBar, code } from "./common.js";

// The Testing Center. Everything here comes from `pso test` (the same engine and report as the CLI): runs started from this page are that
// command, and the history is the workspace's recorded runs (.pso/testing). No value is computed or invented in the browser.

const TONE = { passed: "ok", failed: "bad", error: "bad", "no-tests": "warn", cancelled: "neutral", running: "warn", queued: "neutral", incomplete: "warn", skipped: "neutral" };
const LABEL = { passed: "Passed", failed: "Failed", error: "Runner error", "no-tests": "No tests", cancelled: "Cancelled", running: "Running", queued: "Queued", incomplete: "Incomplete", skipped: "Skipped" };
const ICON = { passed: "circle-check", failed: "circle-x", error: "octagon-alert", "no-tests": "circle-dashed", cancelled: "circle-stop", running: "loader", queued: "clock", incomplete: "circle-ellipsis", skipped: "circle-minus" };
const status = (s, extra) => el("span", { class: `badge ${TONE[s] ?? "neutral"}`, title: extra ?? LABEL[s] ?? s }, icon(ICON[s] ?? "circle-help"), " ", LABEL[s] ?? s);
const ms = (n) => (n == null ? "-" : n < 1000 ? `${n} ms` : n < 60_000 ? `${(n / 1000).toFixed(1)} s` : `${Math.floor(n / 60_000)} min ${Math.round((n % 60_000) / 1000)} s`);
const counts = (c) => (c ? `${c.passed}/${c.total}` : "-");
const KIND = { service: "Service", orchestrator: "Orchestrator", fei: "FEI", mei: "MEI" };
const pct = (m) => (m ? `${m.percent}% (${m.covered}/${m.total})` : "unavailable");

export async function testingView(ctx) {
  const d = await api.testing();
  if (d.error) throw new Error(d.error);
  const selectedId = ctx.params[0] ?? d.history[0]?.id;
  const run = selectedId ? await api.testingRun(selectedId).catch(() => null) : null;
  const report = run && !run.error ? run : null;
  const live = d.enabled ? await api.testingLive(0).catch(() => ({ live: null })) : { live: null };
  const installed = d.projects.filter((p) => p.psoTesting !== "absent").length;

  const page = Page({ title: "Testing", question: "Do the tests of every project pass, and when one fails, what exactly failed and where?", docs: { path: "testing/overview.html", text: "PSO Testing" } },
    d.enabled ? null : el("p", { class: "callout info" }, icon("shield-check"), "Read-only: the history and the reports below are the runs recorded by pso test in this workspace. Start Studio with `pso studio --testing` to run and cancel tests from this page."),
    el("div", { class: "metrics" },
      MetricCard({ label: "Testable projects", value: String(d.projects.length), hint: `${installed} with PSO Testing`, iconName: "boxes" }),
      MetricCard({ label: "Last run", value: report ? LABEL[report.status] ?? report.status : "none", tone: report ? TONE[report.status] : "neutral", hint: report ? `${fmtTime(report.startedAt)}, ${ms(report.durationMs)}` : "run pso test", iconName: report ? ICON[report.status] : "circle-dashed" }),
      MetricCard({ label: "Passed", value: report ? counts(report.counts) : "-", tone: report?.counts.failed ? "bad" : "neutral", hint: report ? `${report.counts.failed} failed, ${report.counts.skipped} skipped` : "", iconName: "list-checks" }),
      MetricCard({ label: "Incomplete", value: report ? String(report.counts.incomplete) : "-", tone: report?.counts.incomplete ? "warn" : "neutral", hint: "pending scenarios: never counted as passed", iconName: "circle-ellipsis" }),
      MetricCard({ label: "Coverage", value: report?.request.coverage ? coverageSummary(report) : "not measured", hint: report?.request.coverage ? "lines, all projects (covered / total)" : "run with coverage to measure", iconName: "chart-pie" })),
    d.enabled ? controls(ctx, d, live.live) : null,
    Panel({ title: "Projects", iconName: "folder-tree", help: "Every project of the workspace with its native runner. A project without PSO Testing still runs its own tests; pso testing:install adds the PSO libraries." },
      DataTable({ caption: "Testable projects", rows: d.projects, pageSize: 20, columns: [
        { key: "name", label: "Project", render: (p) => el("strong", {}, p.name) },
        { key: "kind", label: "Kind", render: (p) => KIND[p.kind] ?? p.kind },
        { key: "framework", label: "Runtime", render: (p) => el("span", { class: "chip" }, p.framework) },
        { key: "psoTesting", label: "PSO Testing", render: (p) => (p.psoTesting === "installed" ? Badge("installed", "ok") : p.psoTesting === "declared" ? Badge("dependencies not installed", "warn", "declared in package.json; run npm install (frontends: pso frontend:install)") : Badge("not installed", "warn", `pso testing:install --${p.kind} ${p.name}`)) },
        { key: "last", label: "Last result", render: (p) => (p.last ? el("span", { class: "row" }, status(p.last.status), el("span", { class: "muted small" }, `${counts(p.last.counts)} ${p.last.category}`)) : el("span", { class: "muted" }, "never run")), sort: (a, b) => String(a.last?.status ?? "").localeCompare(String(b.last?.status ?? "")) },
        { key: "coverage", label: "Lines covered", render: (p) => (p.last?.coverage != null ? `${p.last.coverage}%` : el("span", { class: "muted" }, "-")) },
      ] })),
    report ? runDetail(report) : Panel({ title: "Results", iconName: "list-checks" }, EmptyState({ title: "No recorded run yet", text: "Runs started with pso test (from the terminal or from this page) are recorded in this workspace and shown here.", iconName: "flask-conical" }), CommandHint("pso test --all")),
    Panel({ title: "History", iconName: "history", help: "The last 50 runs of this workspace (.pso/testing/runs). Select one to see its results." },
      DataTable({ caption: "Recorded test runs", rows: d.history, pageSize: 10, onRowClick: (r) => { location.hash = `#/testing/${encodeURIComponent(r.id)}`; }, rowLabel: () => "show this run", empty: EmptyState({ title: "No runs recorded", iconName: "history" }), columns: [
        { key: "id", label: "Run", render: (r) => el("span", { class: "mono" }, r.id), mono: true },
        { key: "startedAt", label: "Started", render: (r) => new Date(r.startedAt).toLocaleString() },
        { key: "status", label: "Status", render: (r) => status(r.status) },
        { key: "counts", label: "Passed", render: (r) => `${counts(r.counts)}${r.counts.failed ? `, ${r.counts.failed} failed` : ""}${r.counts.incomplete ? `, ${r.counts.incomplete} incomplete` : ""}` },
        { key: "categories", label: "Types", render: (r) => r.categories.join(", ") },
        { key: "projects", label: "Projects", render: (r) => (r.projects.length > 3 ? plural(r.projects.length, "project") : r.projects.join(", ")) },
        { key: "durationMs", label: "Duration", render: (r) => ms(r.durationMs), sort: (a, b) => a.durationMs - b.durationMs },
      ] })),
    Panel({ title: "From the terminal", iconName: "terminal" }, el("div", { class: "stack" }, CommandHint("pso test --all"), CommandHint("pso test --failed"), CommandHint("pso test --service <name> --coverage"), CommandHint("pso make:test <Component> --service <name>"), CommandHint("pso testing:install --all --dry-run"), CommandHint("pso test:report --report html"))));
  return page;
}

function coverageSummary(r) {
  let cov = 0, tot = 0;
  for (const p of r.projects) if (p.coverage && p.coverage.lines) { cov += p.coverage.lines.covered; tot += p.coverage.lines.total; }
  return tot ? `${Math.round((cov / tot) * 10000) / 100}%` : "unavailable";
}

// ---------------------------------------------------------------- run controls and live progress (only with --testing)
function controls(ctx, d, live) {
  const project = el("select", { "aria-label": "Project" }, el("option", { value: "" }, "All projects"), ...d.projects.map((p) => el("option", { value: p.name }, `${p.name} (${KIND[p.kind] ?? p.kind})`)));
  const types = new Set(["unit"]);
  const chips = d.categories.map((c) => { const b = el("button", { class: "chip-toggle", type: "button", "aria-pressed": String(types.has(c)), onclick: () => { if (types.has(c) && types.size > 1) types.delete(c); else types.add(c); b.setAttribute("aria-pressed", String(types.has(c))); } }, c); return b; });
  const coverage = el("input", { type: "checkbox", id: "t-cov" });
  const failed = el("input", { type: "checkbox", id: "t-failed" });
  const filter = el("input", { type: "search", "aria-label": "Test name filter", placeholder: "test name contains...", autocomplete: "off", spellcheck: "false" });
  const progress = el("div", { class: "stack", "aria-live": "polite" });
  const log = el("pre", { class: "diag-text", "aria-label": "Runner output" }, "(no run in progress)");
  const runBtn = Button({ label: "Run tests", iconName: "play", variant: "primary", onclick: () => start() });
  const cancelBtn = Button({ label: "Cancel", iconName: "square", onclick: () => cancel(), disabled: true });
  let since = 0, timer = null, lines = [];

  const paint = (l) => {
    const running = l && !l.finished;
    runBtn.toggleAttribute("disabled", !!running); cancelBtn.toggleAttribute("disabled", !running);
    if (!l) { progress.replaceChildren(el("p", { class: "muted" }, "Choose the projects and test types, then run.")); return; }
    const done = l.projects.filter((p) => !["queued", "running"].includes(p.status)).length;
    progress.replaceChildren(
      el("div", { class: "row wrap" }, running ? status("running", "in progress") : status(l.status ?? "error"), el("span", { class: "mono small" }, l.args.join(" ")), l.id ? el("span", { class: "muted small mono" }, l.id) : null, el("span", { class: "muted small" }, `${done}/${l.projects.length} project run(s) finished`)),
      el("ul", { class: "plain" }, l.projects.map((p) => el("li", { class: "row wrap" }, status(p.status), el("strong", {}, p.project), el("span", { class: "muted small" }, `${p.framework} - ${p.category}`), p.counts ? el("span", { class: "small" }, `${p.counts.passed}/${p.counts.total} passed${p.counts.failed ? `, ${p.counts.failed} failed` : ""}${p.counts.incomplete ? `, ${p.counts.incomplete} incomplete` : ""}`) : null, p.durationMs ? el("span", { class: "muted small" }, ms(p.durationMs)) : null))));
  };
  const poll = async () => {
    if (!document.contains(progress)) { clearInterval(timer); return; } // the view was left
    const r = await api.testingLive(since).catch(() => null);
    if (!r || !r.live) return;
    for (const x of r.live.log) lines.push(x.project ? `[${x.project}] ${x.line}` : x.line);
    if (lines.length > 400) lines = lines.slice(-400);
    since = r.live.next;
    log.textContent = lines.join("\n") || "(waiting for the runner output)";
    log.scrollTop = log.scrollHeight;
    paint(r.live);
    if (r.live.finished) { clearInterval(timer); timer = null; toast(`Test run ${LABEL[r.live.status] ?? r.live.status}`, TONE[r.live.status] === "ok" ? "ok" : "bad"); setTimeout(() => { location.hash = r.live.id ? `#/testing/${encodeURIComponent(r.live.id)}` : "#/testing"; ctx.rerender(); }, 400); }
  };
  const watch = () => { clearInterval(timer); timer = setInterval(poll, 1000); poll(); };
  async function start() {
    const body = { ...(project.value ? { project: project.value } : {}), types: [...types], coverage: coverage.checked, failed: failed.checked, ...(filter.value.trim() ? { filter: filter.value.trim() } : {}) };
    try { const r = await api.testingStart(body); toast(`Started: ${r.command}`); since = 0; lines = []; watch(); } catch (e) { toast(e.message, "bad"); }
  }
  async function cancel() { try { await api.testingCancel(); toast("Cancelling: stopping the runners and their containers", "warn"); } catch (e) { toast(e.message, "bad"); } }

  paint(live);
  if (live && !live.finished) watch();
  return Panel({ title: "Run", iconName: "play", help: "Runs pso test in this workspace: the same command, runners and report as the terminal. Default: unit tests only." },
    el("div", { class: "row wrap" }, el("label", { class: "field" }, el("span", {}, "Projects"), project), el("div", { class: "row wrap", role: "group", "aria-label": "Test types" }, ...chips),
      el("label", { class: "row", for: "t-cov" }, coverage, "Coverage"), el("label", { class: "row", for: "t-failed" }, failed, "Only what failed last"),
      el("label", { class: "field grow" }, icon("search"), filter), runBtn, cancelBtn),
    progress, el("details", {}, el("summary", {}, "Runner output"), log));
}

// ---------------------------------------------------------------- one run: failures (diagnostics), incomplete, suites, coverage
function runDetail(r) {
  const failures = [], incomplete = [];
  for (const p of r.projects) for (const s of p.suites) for (const t of s.tests) { if (t.status === "failed") failures.push({ p, t }); else if (t.status === "incomplete") incomplete.push({ p, t }); }
  const errors = r.projects.flatMap((p) => p.errors.filter((e) => e.code !== "PSO_TEST_NO_TESTS_FOUND").map((e) => ({ p, e })));
  return el("div", { class: "stack" },
    Panel({ title: `Run ${r.id}`, iconName: "list-checks", actions: [status(r.status)] },
      KeyValues([["Started", new Date(r.startedAt).toLocaleString()], ["Duration", ms(r.durationMs)], ["Test types", r.request.categories.join(", ")], ["Projects", r.request.projects.join(", ")], r.request.filter ? ["Filter", code(r.request.filter)] : null, r.request.failedOnly ? ["Selection", "only the tests that failed in the previous run"] : null]),
      StackedBar([{ label: "passed", value: r.counts.passed, tone: "ok" }, { label: "failed", value: r.counts.failed, tone: "bad" }, { label: "incomplete", value: r.counts.incomplete, tone: "warn" }, { label: "skipped", value: r.counts.skipped, tone: "idle" }, { label: "cancelled", value: r.counts.cancelled, tone: "unknown" }], "Test results"),
      DataTable({ caption: "Project results of this run", rows: r.projects, pageSize: 20, columns: [
        { key: "project", label: "Project", render: (p) => el("strong", {}, p.project) },
        { key: "framework", label: "Runtime", render: (p) => p.framework },
        { key: "category", label: "Type" },
        { key: "status", label: "Status", render: (p) => status(p.status) },
        { key: "counts", label: "Passed", render: (p) => `${counts(p.counts)}${p.counts.failed ? `, ${p.counts.failed} failed` : ""}${p.counts.incomplete ? `, ${p.counts.incomplete} incomplete` : ""}${p.counts.skipped ? `, ${p.counts.skipped} skipped` : ""}` },
        { key: "runner", label: "Runner", render: (p) => el("span", { class: "small" }, `${p.runner.name}${p.runner.toolchain === "docker" ? " (container)" : ""}`) },
        { key: "durationMs", label: "Duration", render: (p) => ms(p.durationMs), sort: (a, b) => a.durationMs - b.durationMs },
      ] })),
    errors.length ? Panel({ title: "Runner and project failures", iconName: "octagon-alert", help: "Not a failing test: the project could not be built, its dependencies are missing, the runner crashed or timed out." },
      el("ul", { class: "diag-list" }, errors.map(({ p, e }) => el("li", { class: "diag-card" }, el("div", { class: "row wrap" }, Badge(e.code, "bad"), el("strong", {}, p.project)), el("pre", { class: "diag-text" }, e.message), e.hint ? el("p", {}, icon("lightbulb"), " ", e.hint) : null, e.stack ? el("details", {}, el("summary", {}, "Runner output"), el("pre", { class: "diag-text" }, e.stack)) : null)))) : null,
    failures.length ? Panel({ title: `Failed tests (${failures.length})`, iconName: "circle-x" }, el("ul", { class: "diag-list" }, failures.slice(0, 100).map(({ p, t }) => failureCard(p, t)))) : null,
    incomplete.length ? Panel({ title: `Incomplete (${incomplete.length})`, iconName: "circle-ellipsis", help: "Pending scenarios (generated by pso make:test or marked pending): reported, never counted as passed." },
      el("ul", { class: "plain" }, incomplete.slice(0, 200).map(({ p, t }) => el("li", { class: "row wrap" }, status("incomplete"), el("strong", {}, p.project), el("span", { class: "mono small" }, `${t.suite} > ${t.name}`), t.output ? el("span", { class: "muted small" }, t.output) : null)))) : null,
    r.request.coverage ? coveragePanel(r) : null,
    suitesPanel(r));
}

function failureCard(p, t) {
  const d = t.diagnostic ?? { code: "PSO_TEST_ASSERTION_FAILED", message: "(the runner gave no detail)", unavailable: ["expected", "actual", "location"] };
  const src = el("div", {});
  const loc = d.location ? `${d.location.file}${d.location.line ? `:${d.location.line}` : ""}` : null;
  const showSource = async (btn) => {
    btn.setAttribute("disabled", "");
    try {
      const s = await api.testingSource(p.project, d.location.file, d.location.line ?? 1);
      if (s.error) { src.replaceChildren(el("p", { class: "muted small" }, s.error)); return; }
      src.replaceChildren(el("pre", { class: "diag-text source", tabindex: "0", role: "region", "aria-label": `${s.file} around line ${s.line}` }, s.lines.map((text, i) => { const n = s.from + i; return el("span", { class: n === s.line ? "src-line hit" : "src-line" }, `${String(n).padStart(4)}  ${text}\n`); })));
    } finally { btn.removeAttribute("disabled"); }
  };
  const diffs = d.differences?.length ? DataTable({ caption: "Differences", rows: d.differences, pageSize: 20, columns: [{ key: "path", label: "Path", mono: true }, { key: "kind", label: "Change" }, { key: "expected", label: "Expected", mono: true, render: (x) => x.expected ?? "-" }, { key: "actual", label: "Actual", mono: true, render: (x) => x.actual ?? "-" }] }) : null;
  return el("li", { class: "diag-card" },
    el("div", { class: "row wrap" }, Badge(d.code, "bad"), el("strong", {}, p.project), el("span", { class: "mono small" }, `${t.suite} > ${t.name}`), t.durationMs != null ? el("span", { class: "muted small" }, ms(t.durationMs)) : null),
    el("pre", { class: "diag-text" }, d.message),
    KeyValues([
      ["Location", loc ? el("span", { class: "row wrap" }, code(loc), Button({ label: "Show source", iconName: "file-code", variant: "ghost", onclick: (e) => showSource(e.currentTarget) })) : el("span", { class: "muted" }, "unavailable: the runner did not report a file inside the project")],
      d.expected !== undefined ? ["Expected", el("pre", { class: "diag-text" }, d.expected)] : null,
      d.actual !== undefined ? ["Actual", el("pre", { class: "diag-text" }, d.actual)] : null,
      d.exception?.type ? ["Exception", code(d.exception.type)] : null,
      ["Values from", d.source === "pso-assertion" ? "a PSO assertion (structured)" : d.source === "runner-text" ? "the runner's message text" : d.source === "runner-structured" ? "the runner's report" : d.source ?? "-"],
      d.unavailable?.length ? ["Not reported", el("span", { class: "muted" }, d.unavailable.join(", "))] : null,
    ]),
    src, diffs,
    d.stack ? el("details", {}, el("summary", {}, "Stack trace"), el("pre", { class: "diag-text" }, d.stack)) : null,
    t.output ? el("details", {}, el("summary", {}, "Test output"), el("pre", { class: "diag-text" }, t.output)) : null);
}

function coveragePanel(r) {
  return Panel({ title: "Coverage", iconName: "chart-pie", help: "As measured by each project's own coverage tool. A metric the tool does not measure is shown as unavailable, never as 0%." },
    DataTable({ caption: "Coverage per project", rows: r.projects, pageSize: 20, columns: [
      { key: "project", label: "Project", render: (p) => el("strong", {}, p.project) },
      { key: "format", label: "Tool", render: (p) => (p.coverage && "format" in p.coverage ? p.coverage.format : "-") },
      { key: "lines", label: "Lines", render: (p) => (p.coverage && "format" in p.coverage ? pct(p.coverage.lines) : el("span", { class: "muted" }, p.coverage?.reason ?? "unavailable")) },
      { key: "branches", label: "Branches", render: (p) => (p.coverage && "format" in p.coverage ? pct(p.coverage.branches) : "-") },
      { key: "threshold", label: "Threshold", render: (p) => (p.coverage?.threshold ? (p.coverage.threshold.met ? Badge("met", "ok") : Badge("below", "bad")) : "-") },
    ] }),
    ...r.projects.filter((p) => p.coverage && "files" in p.coverage && p.coverage.files.length).map((p) => el("details", {}, el("summary", {}, `${p.project}: ${plural(p.coverage.files.length, "file")}`),
      DataTable({ caption: `Coverage of ${p.project} per file`, rows: p.coverage.files, pageSize: 15, columns: [{ key: "file", label: "File", mono: true }, { key: "lines", label: "Lines", render: (f) => pct(f.lines), sort: (a, b) => (a.lines?.percent ?? 0) - (b.lines?.percent ?? 0) }, { key: "branches", label: "Branches", render: (f) => pct(f.branches) }, { key: "uncoveredLines", label: "Uncovered lines", render: (f) => (f.uncoveredLines?.length ? el("span", { class: "mono small" }, f.uncoveredLines.slice(0, 20).join(", ") + (f.uncoveredLines.length > 20 ? ", ..." : "")) : "-") }] }))));
}

function suitesPanel(r) {
  const rows = r.projects.flatMap((p) => p.suites.map((s) => ({ project: p.project, name: s.name, file: s.file, tests: s.tests, passed: s.tests.filter((t) => t.status === "passed").length, failed: s.tests.filter((t) => t.status === "failed").length, other: s.tests.filter((t) => t.status !== "passed" && t.status !== "failed").length })));
  if (!rows.length) return null;
  return Panel({ title: "Explorer", iconName: "list-tree", help: "Every suite and test of the run, as the runner reported it." },
    DataTable({ caption: "Test suites", rows, pageSize: 25, columns: [
      { key: "project", label: "Project" },
      { key: "name", label: "Suite", render: (s) => el("details", {}, el("summary", { class: "mono small" }, s.name), el("ul", { class: "plain" }, s.tests.map((t) => el("li", { class: "row wrap" }, status(t.status), el("span", { class: "small" }, t.name), t.durationMs != null ? el("span", { class: "muted small" }, ms(t.durationMs)) : null)))) },
      { key: "passed", label: "Passed", render: (s) => `${s.passed}/${s.tests.length}`, sort: (a, b) => a.passed - b.passed },
      { key: "failed", label: "Failed", render: (s) => (s.failed ? Badge(String(s.failed), "bad") : "0"), sort: (a, b) => a.failed - b.failed },
      { key: "other", label: "Skipped / incomplete", render: (s) => String(s.other) },
    ] }));
}
