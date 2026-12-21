// Places the bundled development kit (dependency/: kit.json, dotnet/nuget, php/composer, python/wheels, rust/cargo) inside the CLI package for
// `npm pack` (packages/cli prepack), and removes that copy afterwards (postpack), so the repository keeps ONE copy in dependency/.
// The installer and portable builds take the same files straight from dependency/ (dist.config.json).
//   node support/scripts/stage-cli-dependency.mjs           stage into packages/cli/dependency/ (verified against kit.json)
//   node support/scripts/stage-cli-dependency.mjs --clean   remove packages/cli/dependency/
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = join(ROOT, "dependency"), DST = join(ROOT, "packages", "cli", "dependency");
rmSync(DST, { recursive: true, force: true });
if (process.argv.includes("--clean")) process.exit(0);

const kitFile = join(SRC, "kit.json");
if (!existsSync(kitFile)) { console.error("dependency/kit.json is missing: build the kit first (node support/scripts/build-sdks.mjs)"); process.exit(1); }
const kit = JSON.parse(readFileSync(kitFile, "utf8"));
mkdirSync(DST, { recursive: true });
cpSync(kitFile, join(DST, "kit.json"));
for (const [rel, hash] of Object.entries(kit.files)) {
  const eco = rel.slice(0, rel.indexOf("/")), dir = kit.roots?.[eco] ?? eco, name = rel.slice(eco.length + 1);
  const from = join(SRC, ...dir.split("/"), ...name.split("/"));
  if (!existsSync(from) || createHash("sha256").update(readFileSync(from)).digest("hex") !== hash) { console.error(`dependency/${dir}/${name} does not match kit.json: rebuild the kit (node support/scripts/build-sdks.mjs)`); rmSync(DST, { recursive: true, force: true }); process.exit(1); }
  // the cargo kit is a source tree: a file may sit in sub-folders
  const to = join(DST, ...dir.split("/"), ...name.split("/"));
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to);
}
console.error(`staged ${Object.keys(kit.files).length} kit files into packages/cli/dependency/`);
