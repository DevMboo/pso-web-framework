// Expected-versus-actual comparison and redaction for test diagnostics. Shared by the engine (normalizing runner output) and the report
// renderers. The same structured format is produced by the PSO testing libraries of every language (the `PSO-DIFF:` marker).
/** One difference between expected and actual, at a JSON path (`$` is the whole value). Same shape in every PSO testing library. */
export interface Difference { path: string; kind: "changed" | "missing" | "unexpected" | "type"; expected?: string; actual?: string }

const SENSITIVE_KEY = /pass(word|wd)?|secret|token|api[-_]?key|authori[sz]ation|cookie|private[-_]?key|credential|client[-_]?secret|signing[-_]?key/i;
const RULES: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[redacted private key]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [redacted]"],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g, "[redacted jwt]"],
  [/("?(?:password|passwd|secret|token|access_token|refresh_token|id_token|client_secret|api[-_]?key|authorization)"?\s*[:=]\s*"?)(?!(?:Bearer|Basic) )[^"&,\s}]{1,512}/gi, "$1[redacted]"],
  [/([a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)[^@\s/]+@/gi, "$1[redacted]@"],
  [/\b(gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "[redacted credential]"],
];

/** Removes passwords, tokens, private keys, authorization values and credentials in URLs from text. */
export function redact(text: string): string {
  let t = text;
  for (const [re, by] of RULES) t = t.replace(re, by);
  return t;
}

/** Redacts, then keeps at most `max` characters (the end is kept for logs, where the failure is). */
export function bound(text: string, max: number, keep: "start" | "end" = "start"): string {
  const t = redact(text);
  if (t.length <= max) return t;
  return keep === "end" ? `[... ${t.length - max} characters omitted]\n${t.slice(-max)}` : `${t.slice(0, max)}\n[... ${t.length - max} characters omitted]`;
}

/** A short, typed, bounded rendering of a value (strings quoted; objects as compact JSON; circular references marked). */
export function show(v: unknown, max = 200): string {
  let s: string;
  if (typeof v === "string") s = JSON.stringify(v);
  else if (v === undefined) s = "undefined";
  else if (typeof v === "bigint") s = `${v}n`;
  else if (typeof v === "function") s = `[function ${(v as { name?: string }).name || "anonymous"}]`;
  else {
    const seen = new WeakSet<object>();
    try { s = JSON.stringify(v, (_k, x) => { if (typeof x === "object" && x !== null) { if (seen.has(x)) return "[circular]"; seen.add(x); } if (typeof x === "bigint") return `${x}n`; return x; }) ?? String(v); }
    catch { s = String(v); }
  }
  return redact(s.length > max ? `${s.slice(0, max)}... (${s.length} characters)` : s);
}

const kindOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const keyPath = (base: string, k: string): string => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? `${base}.${k}` : `${base}[${JSON.stringify(k)}]`);

/**
 * The differences between two values, by JSON path: changed leaves, missing and unexpected properties, type changes, array length.
 * Bounded (`limit` differences, `maxDepth` levels), safe with circular references, sensitive properties shown as [redacted].
 */
export function diffValues(expected: unknown, actual: unknown, o: { limit?: number; maxDepth?: number } = {}): Difference[] {
  const out: Difference[] = [];
  const limit = o.limit ?? 50, maxDepth = o.maxDepth ?? 32;
  const seen = new WeakMap<object, object>();
  const walk = (e: unknown, a: unknown, path: string, depth: number, sensitive: boolean): void => {
    if (out.length >= limit) return;
    const val = (x: unknown) => (sensitive ? "[redacted]" : show(x));
    if (Object.is(e, a)) return;
    const ke = kindOf(e), ka = kindOf(a);
    if (ke !== ka) { out.push({ path, kind: "type", expected: `${val(e)} (${ke})`, actual: `${val(a)} (${ka})` }); return; }
    if (ke !== "object" && ke !== "array") { out.push({ path, kind: "changed", expected: val(e), actual: val(a) }); return; }
    const eo = e as Record<string, unknown>, ao = a as Record<string, unknown>;
    if (seen.get(eo) === ao) return; // this pair is already being compared higher up (circular)
    seen.set(eo, ao);
    if (depth >= maxDepth) { out.push({ path, kind: "changed", expected: "[nested deeper than the comparison limit]", actual: "[nested deeper than the comparison limit]" }); return; }
    if (ke === "array") {
      const ea = e as unknown[], aa = a as unknown[];
      for (let i = 0; i < Math.max(ea.length, aa.length) && out.length < limit; i++) {
        const p = `${path}[${i}]`;
        if (i >= aa.length) out.push({ path: p, kind: "missing", expected: val(ea[i]) });
        else if (i >= ea.length) out.push({ path: p, kind: "unexpected", actual: val(aa[i]) });
        else walk(ea[i], aa[i], p, depth + 1, sensitive);
      }
      return;
    }
    for (const k of new Set([...Object.keys(eo), ...Object.keys(ao)])) {
      if (out.length >= limit) return;
      const p = keyPath(path, k), sens = sensitive || SENSITIVE_KEY.test(k);
      const show2 = (x: unknown) => (sens ? "[redacted]" : show(x));
      if (!(k in ao)) out.push({ path: p, kind: "missing", expected: show2(eo[k]) });
      else if (!(k in eo)) out.push({ path: p, kind: "unexpected", actual: show2(ao[k]) });
      else walk(eo[k], ao[k], p, depth + 1, sens);
    }
  };
  walk(expected, actual, "$", 0, false);
  return out;
}

/** Line differences of two multiline texts (first differing lines, with their line numbers). */
export function diffLines(expected: string, actual: string, limit = 20): Difference[] {
  const e = expected.split(/\r?\n/), a = actual.split(/\r?\n/), out: Difference[] = [];
  for (let i = 0; i < Math.max(e.length, a.length) && out.length < limit; i++) {
    if (e[i] === a[i]) continue;
    const path = `line ${i + 1}`;
    if (i >= a.length) out.push({ path, kind: "missing", expected: show(e[i]) });
    else if (i >= e.length) out.push({ path, kind: "unexpected", actual: show(a[i]) });
    else out.push({ path, kind: "changed", expected: show(e[i]), actual: show(a[i]) });
  }
  return out;
}

/** The structured comparison PSO assertions emit in every language: `PSO-DIFF: <base64url of {"expected","actual","differences"}>`. */
export interface PsoDiffPayload { v: 1; expected?: string; actual?: string; differences?: Difference[]; message?: string; code?: string }
export const PSO_DIFF_MARKER = "PSO-DIFF:";

export function encodePsoDiff(p: PsoDiffPayload): string {
  return `${PSO_DIFF_MARKER} ${Buffer.from(JSON.stringify(p), "utf8").toString("base64url")}`;
}

export function decodePsoDiff(text: string | undefined): PsoDiffPayload | undefined {
  const m = text ? /PSO-DIFF:\s*([A-Za-z0-9_-]{4,})/.exec(text) : null;
  if (!m) return undefined;
  try {
    const p = JSON.parse(Buffer.from(m[1]!, "base64url").toString("utf8")) as PsoDiffPayload;
    if (p?.v !== 1) return undefined;
    const clean = (s?: string) => (typeof s === "string" ? redact(s).slice(0, 2000) : undefined);
    return {
      v: 1, ...(clean(p.expected) !== undefined ? { expected: clean(p.expected)! } : {}), ...(clean(p.actual) !== undefined ? { actual: clean(p.actual)! } : {}),
      ...(clean(p.message) ? { message: clean(p.message)! } : {}), ...(typeof p.code === "string" && /^PSO_TEST_[A-Z_]+$/.test(p.code) ? { code: p.code } : {}),
      ...(Array.isArray(p.differences) ? { differences: p.differences.slice(0, 50).filter((d) => d && typeof d.path === "string").map((d) => ({ path: d.path.slice(0, 300), kind: (["changed", "missing", "unexpected", "type"].includes(d.kind) ? d.kind : "changed") as Difference["kind"], ...(d.expected !== undefined ? { expected: clean(String(d.expected))! } : {}), ...(d.actual !== undefined ? { actual: clean(String(d.actual))! } : {}) })) } : {}),
    };
  } catch { return undefined; }
}

/** The message without the marker line (what a person reads). */
export const stripPsoDiff = (text: string): string => text.replace(/\s*PSO-DIFF:\s*[A-Za-z0-9_-]+\s*/g, "\n").trim();
