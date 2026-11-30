// `node --import @pso/testing/register --test ...`: lets node:test run the sources of PSO projects as they are written, with the project's
// OWN TypeScript compiler and Vue SFC compiler (nothing else is introduced):
//   .ts / .tsx / .mts  TypeScript transpiled with the project's tsconfig options (decorators of orchestrators and Angular, React JSX);
//                      CommonJS or ESM decided by the nearest package.json, like Node itself
//   .vue               compiled with vue/compiler-sfc (script setup + template), then TypeScript
//   Angular            templateUrl / styleUrl(s) of @Component inlined, so TestBed compiles components without a resource loader
//   .css / assets      empty module / the file name (a test never needs a bundler for them)
//   relative imports without an extension (orchestrator sources) resolved to .ts / .tsx / index.ts
// Only files inside the project (not node_modules) are transformed. Synchronous hooks: they apply to require() and import alike.
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, extname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRequire = createRequire(join(process.cwd(), "package.json"));
type Ts = typeof import("typescript");
let ts: Ts | null | undefined;
const typescript = (): Ts | null => {
  if (ts === undefined) { try { ts = projectRequire("typescript") as Ts; } catch { ts = null; } }
  return ts;
};

const tsOptionsCache = new Map<string, Record<string, unknown>>();
function compilerOptionsFor(file: string): Record<string, unknown> {
  let dir = dirname(file);
  for (;;) {
    const cfg = join(dir, "tsconfig.json");
    if (existsSync(cfg)) {
      const hit = tsOptionsCache.get(cfg); if (hit) return hit;
      const t = typescript();
      let opts: Record<string, unknown> = {};
      if (t) { const read = t.readConfigFile(cfg, t.sys.readFile); if (!read.error) opts = t.parseJsonConfigFileContent(read.config, t.sys, dir).options as Record<string, unknown>; }
      tsOptionsCache.set(cfg, opts);
      return opts;
    }
    const up = dirname(dir); if (up === dir) return {}; dir = up;
  }
}

const typeCache = new Map<string, "module" | "commonjs">();
function packageType(file: string): "module" | "commonjs" {
  let dir = dirname(file);
  for (;;) {
    const hit = typeCache.get(dir); if (hit) return hit;
    const pj = join(dir, "package.json");
    if (existsSync(pj)) { let t: "module" | "commonjs" = "commonjs"; try { t = (JSON.parse(readFileSync(pj, "utf8")) as { type?: string }).type === "module" ? "module" : "commonjs"; } catch { /* default */ } typeCache.set(dirname(file), t); return t; }
    const up = dirname(dir); if (up === dir) return "commonjs"; dir = up;
  }
}

const ANGULAR_RESOURCE = /\b(templateUrl|styleUrl)\s*:\s*(["'`])([^"'`]+)\2|\bstyleUrls\s*:\s*\[([^\]]*)\]/g;
function inlineAngularResources(source: string, file: string): string {
  if (!/@Component\s*\(/.test(source)) return source;
  const read = (rel: string): string => { const p = resolvePath(dirname(file), rel); return existsSync(p) ? readFileSync(p, "utf8") : ""; };
  return source.replace(ANGULAR_RESOURCE, (_m, key: string | undefined, _q, url: string | undefined, list: string | undefined) => {
    if (key === "templateUrl") return `template: ${JSON.stringify(read(url!))}`;
    if (key === "styleUrl") return `styles: [${JSON.stringify(read(url!))}]`;
    const urls = [...(list ?? "").matchAll(/(["'`])([^"'`]+)\1/g)].map((m) => JSON.stringify(read(m[2]!)));
    return `styles: [${urls.join(", ")}]`;
  });
}

function transpile(source: string, file: string, format: "module" | "commonjs"): string {
  const t = typescript();
  if (!t) throw new Error(`@pso/testing/register needs the project's "typescript" dependency to run ${file}`);
  const own = compilerOptionsFor(file);
  const out = t.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      ...own, noEmit: false, declaration: false, composite: false, incremental: false, emitDeclarationOnly: false,
      module: format === "module" ? t.ModuleKind.ESNext : t.ModuleKind.CommonJS, target: t.ScriptTarget.ES2022,
      ...(file.endsWith(".tsx") && own["jsx"] === undefined ? { jsx: t.JsxEmit.ReactJSX } : {}),
      esModuleInterop: true, allowSyntheticDefaultImports: true, verbatimModuleSyntax: false, isolatedModules: true, sourceMap: false, inlineSourceMap: true, inlineSources: true, rewriteRelativeImportExtensions: false, allowImportingTsExtensions: true,
    } as never,
  });
  return out.outputText;
}

function compileVue(source: string, file: string): string {
  let sfc: typeof import("vue/compiler-sfc");
  try { sfc = projectRequire("vue/compiler-sfc") as typeof import("vue/compiler-sfc"); } catch { throw new Error(`@pso/testing/register needs the project's "vue" dependency to compile ${file}`); }
  const { descriptor, errors } = sfc.parse(source, { filename: file });
  if (errors.length) throw new Error(`${file}: ${errors.map((e) => (e as Error).message ?? String(e)).join("; ")}`);
  const id = Buffer.from(file).toString("base64url").slice(-8);
  const script = descriptor.script || descriptor.scriptSetup ? sfc.compileScript(descriptor, { id, inlineTemplate: true }) : undefined;
  let code = script ? script.content : "const __sfc__ = {};\nexport default __sfc__;";
  if (!descriptor.scriptSetup && descriptor.template) {
    const tpl = sfc.compileTemplate({ source: descriptor.template.content, filename: file, id });
    code = `${code.replace(/export default\s+/, "const __sfc__ = ")}\n${tpl.code.replace(/export function render/, "function render")}\n__sfc__.render = render;\nexport default __sfc__;`;
  }
  const lang = descriptor.scriptSetup?.lang ?? descriptor.script?.lang;
  return lang === "ts" || lang === "tsx" ? transpile(code, `${file}.${lang}`, "module") : code;
}

const inProject = (url: string): boolean => url.startsWith("file:") && !url.includes("/node_modules/");
const ASSET = /\.(svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot)$/i;

registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (e) {
      // extensionless relative imports of TypeScript sources (orchestrator style: "../src/.app/guards/jwt.guard")
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:") && !extname(specifier).match(/\.(m?[jt]sx?|vue|json)$/)) {
        const base = fileURLToPath(new URL(specifier, context.parentURL));
        for (const cand of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) if (existsSync(cand)) return { url: pathToFileURL(cand).href, shortCircuit: true };
      }
      throw e;
    }
  },
  load(url, context, next) {
    if (!inProject(url)) return next(url, context);
    const path = url.split("?")[0]!;
    if (/\.(css|scss|sass|less)$/i.test(path)) return { format: "module", source: "export default {};", shortCircuit: true };
    if (ASSET.test(path)) return { format: "module", source: `export default ${JSON.stringify(path.split("/").pop())};`, shortCircuit: true };
    const file = fileURLToPath(path);
    if (path.endsWith(".vue")) return { format: "module", source: compileVue(readFileSync(file, "utf8"), file), shortCircuit: true };
    if (/\.(ts|tsx|mts|cts)$/.test(path) && !path.endsWith(".d.ts")) {
      const format = path.endsWith(".mts") ? "module" : path.endsWith(".cts") ? "commonjs" : packageType(file);
      return { format, source: transpile(inlineAngularResources(readFileSync(file, "utf8"), file), file, format), shortCircuit: true };
    }
    return next(url, context);
  },
});
