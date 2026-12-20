import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

/**
 * Incremental discovery: a per-file memo of what the static analysers extract from a source file.
 *
 * Every analyser that parses a file (the TypeScript AST of modules, routes and controllers, the Spring application class, frontend
 * declarations) goes through `memoFile(analyzer, file, compute)`. `compute` is a PURE function of the file's text: the memo may return
 * the value it computed on an earlier run instead of parsing the file again. Nothing is ever executed: the memo stores data.
 *
 * Correctness rules (a cached result must be byte-identical to a fresh one):
 *  - a hit without reading the file needs the same size and modification time, and a modification time older than the moment the
 *    entry was last confirmed minus `RACY_MS` (the "racy" window of coarse file-system clocks, the same rule Git applies);
 *  - otherwise the file is read and hashed (SHA-256): same hash = hit, different hash = parsed again;
 *  - values are stored and returned through a JSON round trip on hits AND misses, so a cached and a fresh value are the same data;
 *  - the whole cache is discarded when its fingerprint changes: cache schema, PSO version, the workspace file (configuration and the
 *    plugin set) and the analyser ids (each carries its own version, bumped when its extraction changes);
 *  - `PSO_NO_CACHE=1` (or `pso validate --no-cache`) disables it: every file is parsed, nothing is read from or written to the cache.
 *
 * The CLI keeps the cache in `<workspace>/.infra/work/cache/discovery.json` (local work state, never committed: see @pso/infra layout).
 * A cache that cannot be read is ignored; one that cannot be written is not an error (read-only checkouts in CI still validate).
 */

export const DISCOVERY_CACHE_SCHEMA = 1;
const RACY_MS = 2000;

interface Entry { size: number; mtimeMs: number; sha256: string; checkedAt: number; value: unknown }
interface CacheFile { schema: number; fingerprint: string; entries: Record<string, Entry> }

export interface MemoStats { hits: number; rehashed: number; parsed: number; uncached: number }

interface Active { root: string; fingerprint: string; file: string; prepare: (() => void) | undefined; entries: Map<string, Entry>; touched: Set<string>; dirty: boolean; stats: MemoStats; depth: number }

let active: Active | undefined;

const sha256 = (t: string): string => createHash("sha256").update(t).digest("hex");
const roundTrip = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

/** true when the environment disables the discovery cache */
export const discoveryCacheDisabled = (): boolean => /^(1|true|yes|on)$/i.test(process.env["PSO_NO_CACHE"] ?? "");

/**
 * Opens the discovery cache of a workspace for the current command. `fingerprintParts` are the inputs that invalidate the whole cache
 * (the PSO version and the workspace file's text). `file` is where the cache is kept; `prepare` runs before the first write (it creates
 * the folder with its ignore rules). Re-entrant: nested opens of the same workspace share the cache.
 */
export function openDiscoveryCache(workspaceRoot: string, fingerprintParts: readonly string[], where: { file: string; prepare?: () => void }): void {
  if (active) { if (active.root === workspaceRoot) active.depth++; return; }
  const fingerprint = sha256(JSON.stringify([DISCOVERY_CACHE_SCHEMA, ...fingerprintParts]));
  const file = where.file;
  const entries = new Map<string, Entry>();
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as CacheFile;
    if (raw && raw.schema === DISCOVERY_CACHE_SCHEMA && raw.fingerprint === fingerprint && raw.entries && typeof raw.entries === "object") {
      for (const [k, e] of Object.entries(raw.entries)) if (e && typeof e.size === "number" && typeof e.mtimeMs === "number" && typeof e.sha256 === "string") entries.set(k, e);
    }
  } catch { /* no cache yet, or unreadable: start empty */ }
  active = { root: workspaceRoot, fingerprint, file, prepare: where.prepare, entries, touched: new Set(), dirty: false, stats: { hits: 0, rehashed: 0, parsed: 0, uncached: 0 }, depth: 1 };
}

/** Writes the cache back (when something changed) and closes it. Entries of files that no longer exist are dropped. */
export function closeDiscoveryCache(): MemoStats | undefined {
  if (!active) return undefined;
  if (--active.depth > 0) return active.stats;
  const a = active;
  active = undefined;
  for (const key of [...a.entries.keys()]) {
    if (a.touched.has(key)) continue;
    const rel = key.slice(key.indexOf("\u0000") + 1);
    const abs = isAbsolute(rel) ? rel : join(a.root, ...rel.split("/"));
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) { a.entries.delete(key); a.dirty = true; }
  }
  if (a.dirty) {
    const out: CacheFile = { schema: DISCOVERY_CACHE_SCHEMA, fingerprint: a.fingerprint, entries: Object.fromEntries([...a.entries].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) };
    try {
      a.prepare?.();
      mkdirSync(dirname(a.file), { recursive: true });
      const tmp = `${a.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(out));
      renameSync(tmp, a.file);
    } catch { /* read-only workspace: the next run parses again */ }
  }
  return a.stats;
}

/** the statistics of the open cache (tests and `--json` diagnostics) */
export const discoveryCacheStats = (): MemoStats | undefined => (active ? { ...active.stats } : undefined);

/**
 * The value `compute(text)` extracts from `file`, from the cache when the file has not changed. `analyzer` names the extraction and its
 * version (for example "http.classes@1"): two analysers of the same file never share an entry.
 */
export function memoFile<T>(analyzer: string, file: string, compute: (text: string) => T): T {
  const a = active;
  if (!a) return roundTrip(compute(readText(file)));
  const relRaw = relative(a.root, file);
  const rel = relRaw && !relRaw.startsWith("..") && !isAbsolute(relRaw) ? relRaw.split(sep).join("/") : file;
  const key = `${analyzer}\u0000${rel}`;
  a.touched.add(key);
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st?.isFile()) { a.stats.uncached++; return roundTrip(compute(readText(file))); } // let compute report the problem as before
  const e = a.entries.get(key);
  if (e && e.size === st.size && e.mtimeMs === st.mtimeMs && st.mtimeMs < e.checkedAt - RACY_MS) { a.stats.hits++; return roundTrip(e.value as T); }
  const text = readText(file);
  const hash = sha256(text);
  const now = Date.now();
  if (e && e.sha256 === hash) {
    a.stats.rehashed++;
    a.entries.set(key, { ...e, size: st.size, mtimeMs: st.mtimeMs, checkedAt: now });
    a.dirty = true;
    return roundTrip(e.value as T);
  }
  a.stats.parsed++;
  const value = roundTrip(compute(text));
  a.entries.set(key, { size: st.size, mtimeMs: st.mtimeMs, sha256: hash, checkedAt: now, value: roundTrip(value) });
  a.dirty = true;
  return roundTrip(value);
}

const readText = (file: string): string => readFileSync(file, "utf8");
