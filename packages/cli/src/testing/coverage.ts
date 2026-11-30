// Coverage from the files native tools write: JaCoCo XML (Spring), Cobertura XML (coverlet for .NET, coverage.py for Python), LCOV (node:test)
// and Clover XML (PHPUnit). Aggregates are sums of covered and total units, never averages of percentages. A metric the format or the tool
// does not provide is listed in `unavailable`, never reported as 0 or 100.
import { readFileSync } from "node:fs";
import type { Coverage, CoverageMetric, FileCoverage } from "./report.ts";
import { descendants, kids, parseXml, type XmlNode } from "./xml.ts";

const metric = (covered: number, total: number): CoverageMetric => ({ covered, total, percent: total ? Math.round((covered / total) * 10000) / 100 : 100 });
const sum = (ms: Array<CoverageMetric | undefined>): CoverageMetric | undefined => {
  const present = ms.filter((m): m is CoverageMetric => !!m);
  return present.length ? metric(present.reduce((n, m) => n + m.covered, 0), present.reduce((n, m) => n + m.total, 0)) : undefined;
};
const MAX_UNCOVERED = 500;

export function fromJacoco(xml: string): Coverage {
  const doc = parseXml(xml);
  const files: FileCoverage[] = [];
  for (const pkg of descendants(doc, "package")) {
    for (const sf of kids(pkg, "sourcefile")) {
      const counter = (t: string) => kids(sf, "counter").find((c) => c.attrs["type"] === t);
      const m = (c?: XmlNode) => (c ? metric(Number(c.attrs["covered"]), Number(c.attrs["covered"]) + Number(c.attrs["missed"])) : undefined);
      const uncovered = kids(sf, "line").filter((l) => Number(l.attrs["ci"]) === 0 && Number(l.attrs["mi"]) > 0).map((l) => Number(l.attrs["nr"])).slice(0, MAX_UNCOVERED);
      files.push({ file: `${pkg.attrs["name"]}/${sf.attrs["name"]}`, ...(m(counter("LINE")) ? { lines: m(counter("LINE"))! } : {}), ...(m(counter("BRANCH")) ? { branches: m(counter("BRANCH"))! } : {}), uncoveredLines: uncovered });
    }
  }
  return finish("jacoco", files, []);
}

export function fromCobertura(xml: string): Coverage {
  const doc = parseXml(xml);
  const files = new Map<string, { lines: number; hit: number; branches: number; bhit: number; hasBranches: boolean; uncovered: number[] }>();
  for (const c of descendants(doc, "class")) {
    const f = c.attrs["filename"] ?? c.attrs["name"] ?? "?";
    const e = files.get(f) ?? { lines: 0, hit: 0, branches: 0, bhit: 0, hasBranches: false, uncovered: [] };
    files.set(f, e);
    for (const l of descendants(c, "line")) {
      e.lines++; if (Number(l.attrs["hits"]) > 0) e.hit++; else if (e.uncovered.length < MAX_UNCOVERED) e.uncovered.push(Number(l.attrs["number"]));
      const cc = /\((\d+)\/(\d+)\)/.exec(l.attrs["condition-coverage"] ?? "");
      if (l.attrs["branch"] === "true" && cc) { e.hasBranches = true; e.bhit += Number(cc[1]); e.branches += Number(cc[2]); }
    }
  }
  const list: FileCoverage[] = [...files.entries()].map(([file, e]) => ({ file, lines: metric(e.hit, e.lines), ...(e.hasBranches ? { branches: metric(e.bhit, e.branches) } : {}), uncoveredLines: [...new Set(e.uncovered)].sort((a, b) => a - b) }));
  return finish("cobertura", list, list.some((f) => f.branches) ? [] : ["branches"]);
}

export function fromLcov(text: string): Coverage {
  const files: FileCoverage[] = [];
  let cur: { file: string; lf?: number; lh?: number; brf?: number; brh?: number; uncovered: number[] } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const [k, v = ""] = raw.split(/:(.*)/s);
    if (k === "SF") cur = { file: v, uncovered: [] };
    else if (!cur) continue;
    else if (k === "DA") { const [ln, hits] = v.split(","); if (Number(hits) === 0 && cur.uncovered.length < MAX_UNCOVERED) cur.uncovered.push(Number(ln)); }
    else if (k === "LF") cur.lf = Number(v); else if (k === "LH") cur.lh = Number(v);
    else if (k === "BRF") cur.brf = Number(v); else if (k === "BRH") cur.brh = Number(v);
    else if (k === "end_of_record") {
      files.push({ file: cur.file, ...(cur.lf !== undefined ? { lines: metric(cur.lh ?? 0, cur.lf) } : {}), ...(cur.brf !== undefined && cur.brf > 0 ? { branches: metric(cur.brh ?? 0, cur.brf) } : {}), uncoveredLines: cur.uncovered });
      cur = undefined;
    }
  }
  return finish("lcov", files, files.some((f) => f.branches) ? [] : ["branches"]);
}

export function fromClover(xml: string): Coverage {
  const doc = parseXml(xml);
  const files: FileCoverage[] = [];
  for (const f of descendants(doc, "file")) {
    const m = f.children.find((c) => c.name === "metrics");
    if (!m) continue;
    const uncovered = kids(f, "line").filter((l) => l.attrs["type"] === "stmt" && Number(l.attrs["count"]) === 0).map((l) => Number(l.attrs["num"])).slice(0, MAX_UNCOVERED);
    const st = Number(m.attrs["statements"] ?? 0), cst = Number(m.attrs["coveredstatements"] ?? 0);
    const cond = Number(m.attrs["conditionals"] ?? 0), ccond = Number(m.attrs["coveredconditionals"] ?? 0);
    files.push({ file: f.attrs["path"] ?? f.attrs["name"] ?? "?", lines: metric(cst, st), ...(cond > 0 ? { branches: metric(ccond, cond) } : {}), uncoveredLines: uncovered });
  }
  // Clover counts statements: reported as line coverage of executable statements
  return finish("clover", files, files.some((f) => f.branches) ? [] : ["branches"]);
}

function finish(format: Coverage["format"], files: FileCoverage[], unavailable: string[]): Coverage {
  const lines = sum(files.map((f) => f.lines)), branches = sum(files.map((f) => f.branches));
  return { format, ...(lines ? { lines } : {}), ...(branches ? { branches } : {}), files, unavailable: [...new Set([...unavailable, ...(lines ? [] : ["lines"]), ...(branches ? [] : ["branches"])])] };
}

export function readCoverage(path: string, format: Coverage["format"]): Coverage {
  const text = readFileSync(path, "utf8");
  return format === "jacoco" ? fromJacoco(text) : format === "cobertura" ? fromCobertura(text) : format === "clover" ? fromClover(text) : fromLcov(text);
}

/** Paths of the files inside the project, relative and with forward slashes; files outside it (dependencies, generated code) are dropped. */
export function scopeCoverage(c: Coverage, toRelative: (f: string) => string | undefined): Coverage {
  const files = c.files.map((f) => ({ ...f, file: toRelative(f.file) })).filter((f): f is FileCoverage => typeof f.file === "string");
  const out = finish(c.format, files, c.unavailable);
  return { ...out, unavailable: [...new Set([...c.unavailable.filter((u) => u !== "lines" && u !== "branches"), ...out.unavailable])] };
}

export function applyThreshold(c: Coverage, t: { lines?: number; branches?: number } | undefined): Coverage {
  if (!t || (t.lines === undefined && t.branches === undefined)) return c;
  const okLines = t.lines === undefined || (c.lines !== undefined && c.lines.percent >= t.lines);
  const okBranches = t.branches === undefined || (c.branches !== undefined && c.branches.percent >= t.branches);
  return { ...c, threshold: { ...t, met: okLines && okBranches } };
}
