import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Diagnostic } from "@pso/core";
import ts from "typescript";
import { modulesList } from "./nestjs-modules.ts";

/**
 * What `pso validate` checks in the sources of a NestJS service, without running them: every file is in the folder of its layer, the
 * database is queried in repositories only, and what a module declares is really part of the service.
 */
const FOLDERS: Readonly<Record<string, string>> = {
  ".controller.ts": "controllers", ".service.ts": "services", ".mapper.ts": "mappers", ".provider.ts": "providers", ".repository.ts": "repositories", ".entity.ts": "entities",
  ".contract.ts": "contracts", ".dto.ts": "dto",
};
const DATABASE = /^(typeorm|@nestjs\/typeorm|pg)(\/|$)/;

function sources(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") ? [join(dir, e.name)] : []));
}

/** Every module a file asks for: import, export ... from, import() and require(). */
function importsOf(file: string, text: string): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === "require")) { const a = n.arguments[0]; if (a && ts.isStringLiteralLike(a)) out.push(a.text); }
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.ES2023, true));
  return out;
}

export function nestDiagnostics(dir: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const modules = join(dir, "src", "modules");
  const texts = new Map(sources(modules).map((f) => [relative(modules, f).split(sep).join("/"), readFileSync(f, "utf8")]));
  const index = texts.get("index.ts");
  const listed = index === undefined ? undefined : modulesList(index)?.names;
  if (!listed) out.push({ code: "PSO_NO_SOURCE_ROOT", severity: "error", message: "src/modules/index.ts does not export `modules = [ ... ]`", file: "src/modules/index.ts", hint: "It lists the modules of the service; src/main.ts gives it to startService" });
  for (const [rel, text] of texts) {
    const file = `src/modules/${rel}`, parts = rel.split("/"), layer = parts[1];
    const suffix = Object.keys(FOLDERS).find((s) => rel.endsWith(s));
    if (suffix && (parts.length < 3 || layer !== FOLDERS[suffix])) {
      out.push({ code: "PSO_MISPLACED_RESOURCE", severity: "error", message: `${parts.at(-1)} belongs in ${FOLDERS[suffix]}/ of its module`, file, hint: `Move it to src/modules/<module>/${FOLDERS[suffix]}/` });
      continue;
    }
    if (parts.length > 2 && (layer === "controllers" || layer === "services")) {
      const from = importsOf(file, text), database = from.find((m) => DATABASE.test(m));
      if (database) out.push({ code: "PSO_LAYER_DATABASE", severity: "error", message: `a ${layer.slice(0, -1)} imports "${database}": the database is queried in repositories only`, file, hint: "Move the query to repositories/ (pso make:repository <module> <name>) and inject that class" });
      const repository = layer === "controllers" ? from.find((m) => /(^|\/)repositories\//.test(m)) : undefined;
      if (repository) out.push({ code: "PSO_LAYER_DATABASE", severity: "error", message: `a controller imports "${repository}": it receives and delivers, the service decides`, file, hint: "Call the repository from a class in services/ and inject that class here" });
    }
    const missing = (cls: string | undefined, list: string, where: string): void => {
      if (cls && !new RegExp(`\\b${cls}\\b`).test(list)) out.push({ code: "PSO_MODULE_UNLISTED", severity: "warning", message: `${cls} is not in ${where}: the service does not have it`, file, hint: `Add it to ${where}, or remove the file` });
    };
    const exported = (kind: string): string | undefined => new RegExp(`export\\s+class\\s+(\\w+${kind})\\b`).exec(text)?.[1];
    if (parts.length === 2 && parts[1] === "MODULE.pso.ts" && listed) missing(exported("Module"), listed.join(" "), "src/modules/index.ts");
    if (parts.length > 2 && layer === "controllers") missing(exported("Controller"), texts.get(`${parts[0]}/MODULE.pso.ts`) ?? "", `src/modules/${parts[0]}/MODULE.pso.ts`);
  }
  return out;
}

/** The scopes the routes of a NestJS service declare: the strings in @RequireScopes(...). */
export function nestServiceScopes(dir: string): string[] {
  const scopes = new Set<string>();
  for (const f of sources(join(dir, "src"))) {
    const visit = (n: ts.Node): void => {
      if (ts.isDecorator(n) && ts.isCallExpression(n.expression) && n.expression.expression.getText() === "RequireScopes") for (const a of n.expression.arguments) if (ts.isStringLiteralLike(a)) scopes.add(a.text);
      ts.forEachChild(n, visit);
    };
    visit(ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.ES2023, true));
  }
  return [...scopes].sort();
}
