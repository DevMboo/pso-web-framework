import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The scopes a Rust service's route tables use, read from its sources: every string in `scopes = [...]` (the table's declaration) and
 * in `scopes(...)` (a row's rule) of the `pso::routes!` tables under src/. The macro refuses at compile time a scope a row uses
 * without declaring it, and one declared but unused, so for a service that compiles both give the same list.
 * Comments are left out; `roles(...)` is not a scope.
 */
export function rustServiceScopes(serviceDir: string): string[] {
  const scopes = new Set<string>();
  for (const file of rustSources(join(serviceDir, "src"))) {
    const text = readFileSync(file, "utf8").replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    if (!/\broutes!\s*\{/.test(text)) continue;
    for (const m of text.matchAll(/\bscopes\s*(?:=\s*\[([^\]]*)\]|\(([^)]*)\))/g)) {
      for (const s of (m[1] ?? m[2] ?? "").matchAll(/"([^"\\]*)"/g)) if (s[1]) scopes.add(s[1]);
    }
  }
  return [...scopes].sort();
}

function rustSources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p, { throwIfNoEntry: false });
    if (st?.isDirectory()) out.push(...rustSources(p));
    else if (st?.isFile() && name.endsWith(".rs")) out.push(p);
  }
  return out;
}
