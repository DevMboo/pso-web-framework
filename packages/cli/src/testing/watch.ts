// `pso test --watch` for runners without a watch mode of their own (Rust's libtest): PSO watches the project's sources and runs the
// tests again after each change. Changes that arrive during a run are gathered and start one more run when it ends; a burst of saves
// (an editor writing several files) starts one run. Build output and PSO's own folders are never watched.
//
// A file counts as changed only when its size or modification time changed, or it appeared or disappeared: on Windows a file system
// event also arrives when a tool merely reads a file (Cargo and rustup read Cargo.toml and rust-toolchain.toml on every run), and
// that must not start the next run.
import { existsSync, readdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { join, relative, sep } from "node:path";

/** What a Rust project's tests depend on. */
export const RUST_WATCHED = ["src", "tests", "migrations", "dispatch", "benches", "examples", "Cargo.toml", "Cargo.lock", "build.rs", "rust-toolchain.toml"];
/** Never a reason to run again: build output, PSO's folders, editor and version-control files. */
const IGNORED = /(^|[\\/])(target|\.pso|\.git|node_modules)([\\/]|$)|(~|\.swp|\.swx|\.tmp|\.bak)$|(^|[\\/])4913$/;
export const DEBOUNCE_MS = 300;

export interface WatchOptions {
  dir: string;
  paths: string[];
  /** one run; resolves when it is reported */
  run: (changed: string[]) => Promise<void>;
  /** stops the loop (Ctrl+C) */
  signal: AbortSignal;
  /** told which paths are watched before the first wait */
  onWatching?: (paths: string[]) => void;
  debounceMs?: number;
}

/** Whether a change to `file` (relative to the project) starts a run. */
export function triggers(file: string): boolean {
  return !!file && !IGNORED.test(file);
}

const MAX_TRACKED = 20_000;

/** What identifies a version of a file: size and modification time in whole milliseconds; `undefined` for a folder, `"gone"` when it does not exist. */
function signature(path: string): string | undefined {
  try { const s = statSync(path); return s.isDirectory() ? undefined : `${s.size}:${Math.floor(s.mtimeMs)}`; } catch { return "gone"; }
}

/** The signatures of the watched files, so an event that changed nothing is recognised. */
function snapshot(dir: string, paths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (abs: string): void => {
    if (out.size >= MAX_TRACKED) return;
    const rel = relative(dir, abs).split(sep).join("/");
    if (!triggers(rel)) return;
    const sig = signature(abs);
    if (sig !== undefined) { out.set(rel, sig); return; }
    for (const name of readdirSync(abs)) walk(join(abs, name));
  };
  for (const p of paths) walk(join(dir, p));
  return out;
}

/** Runs once, then again after every change, until the signal aborts. */
export async function watchLoop(o: WatchOptions): Promise<void> {
  const watched = o.paths.filter((p) => existsSync(join(o.dir, p)));
  const known = snapshot(o.dir, watched);
  let pending = new Set<string>(), running = false, timer: NodeJS.Timeout | undefined, wake: (() => void) | undefined;
  const watchers: FSWatcher[] = [];
  const changed = (path: string): void => {
    const file = relative(o.dir, path).split(sep).join("/");
    if (!triggers(file)) return;
    const sig = signature(path);
    if (sig === undefined || known.get(file) === sig || (sig === "gone" && !known.has(file))) return; // a folder, or nothing changed
    if (sig === "gone") known.delete(file); else known.set(file, sig);
    pending.add(file);
    clearTimeout(timer);
    timer = setTimeout(() => wake?.(), o.debounceMs ?? DEBOUNCE_MS);
  };
  for (const p of watched) {
    const abs = join(o.dir, p);
    try {
      // a watched file reports its own name: the event is about the file itself, not a path below it
      const isFile = signature(abs) !== undefined;
      const w = watch(abs, { recursive: !isFile }, (_event, name) => changed(isFile || !name ? abs : join(abs, name.toString())));
      w.on("error", () => undefined); // a watched folder removed while the loop runs: the others keep working
      watchers.push(w);
    } catch { /* not watchable on this platform: the other paths still are */ }
  }
  try {
    let batch: string[] = [];
    while (!o.signal.aborted) {
      running = true;
      await o.run(batch);
      running = false;
      if (o.signal.aborted) break;
      o.onWatching?.(watched);
      await new Promise<void>((resolve) => {
        const done = () => { wake = undefined; o.signal.removeEventListener("abort", done); resolve(); };
        wake = done;
        o.signal.addEventListener("abort", done, { once: true });
        if (pending.size && !running) setTimeout(done, 0); // changes made during the run
      });
      batch = [...pending].sort();
      pending = new Set();
    }
  } finally {
    clearTimeout(timer);
    for (const w of watchers) w.close();
  }
}
