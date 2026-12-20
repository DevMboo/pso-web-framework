import { join } from "node:path";
import { readFileSync } from "node:fs";
import { diag, sortDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { CONVENTIONS, NAME_PATTERNS } from "./conventions.ts";
import type { Discovery } from "./discovery.ts";

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Validates naming, duplicates and contract metadata of a project's discovered resources. */
export function validateProject(projectRoot: string, d: Discovery): Diagnostic[] {
  const out: Diagnostic[] = [...d.diagnostics];
  // a project that follows its framework's own conventions keeps that framework's naming: only duplicates and contracts are checked
  const conv = d.runtime === "node" || d.runtime === "spring-boot" ? CONVENTIONS[d.runtime] : undefined;
  const pattern = conv ? NAME_PATTERNS[conv.nameStyle] : undefined;
  const seen = new Map<string, string>();

  for (const r of d.resources) {
    if (pattern && conv && !pattern.test(r.id)) out.push(diag("error", "PSO_BAD_NAME", `"${r.id}" is not ${conv.nameStyle}-case`, r.file));
    const prev = seen.get(r.key);
    if (prev) out.push(diag("error", "PSO_DUPLICATE_ID", `Duplicate ${r.kind} "${r.id}" (also declared in ${prev})`, r.file));
    else seen.set(r.key, r.file);
    if (r.kind === "contract") out.push(...validateContractFile(join(projectRoot, ...r.file.split("/")), r.file));
  }
  return sortDiagnostics(out);
}

/** Contract = { name, version(semver), service, operations: [{id, method, path}] } — pure data, never executed. */
export function validateContractFile(abs: string, rel: string): Diagnostic[] {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(readFileSync(abs, "utf8")) as Record<string, unknown>;
  } catch (e) {
    return [diag("error", "PSO_CONTRACT_INVALID_JSON", `Cannot parse contract: ${(e as Error).message}`, rel)];
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return [diag("error", "PSO_CONTRACT_SHAPE", "Contract must be a JSON object", rel)];
  const out: Diagnostic[] = [];
  for (const f of ["name", "version", "service"]) {
    if (typeof o[f] !== "string") out.push(diag("error", "PSO_CONTRACT_SHAPE", `Contract field "${f}" is required and must be a string`, rel));
  }
  if (typeof o["version"] === "string" && !SEMVER.test(o["version"])) {
    out.push(diag("error", "PSO_CONTRACT_VERSION", `Contract version "${o["version"]}" is not semver`, rel));
  }
  const ops = o["operations"];
  if (!Array.isArray(ops)) {
    out.push(diag("error", "PSO_CONTRACT_SHAPE", `Contract field "operations" must be an array`, rel));
    return out;
  }
  const ids = new Set<string>();
  for (const op of ops as Array<Record<string, unknown> | null>) {
    const ok = typeof op?.["id"] === "string" && typeof op["method"] === "string" && typeof op["path"] === "string" && op["path"].startsWith("/");
    if (!op || !ok) { out.push(diag("error", "PSO_CONTRACT_OPERATION", `Each operation needs string id, method and a path starting with "/"`, rel)); continue; }
    const id = op["id"] as string;
    if (ids.has(id)) out.push(diag("error", "PSO_CONTRACT_OPERATION", `Duplicate operation id "${id}"`, rel));
    ids.add(id);
  }
  for (const p of contractSchemaProblems(o)) out.push(diag("error", "PSO_CONTRACT_SCHEMA", p, rel));
  return out;
}

/**
 * Optional payload types of a contract, used by `pso make:client` to generate typed clients. Backward compatible: a contract without
 * them is valid. Shape:
 *   "schemas":    { "<PascalName>": { "type": "object", "properties": { "<camelName>": <type> }, "required": ["<camelName>"] }
 *                                 | { "type": "string", "enum": ["A", "B"] } }
 *   operation:    "query": { "<camelName>": <scalar type> }, "request": <type>, "response": <type>
 *   <type>:       { "type": "string", "format"?: "uuid" | "date" | "date-time" | "decimal" } | { "type": "integer", "format"?: "int64" }
 *                 | { "type": "number", "format"?: "decimal" } | { "type": "boolean" } | { "type": "array", "items": <type> } | { "$ref": "<PascalName>" }
 *                 each optionally with "nullable": true and "description": "..."
 * Path parameters are the `{name}` (or `:name`) segments of the operation path.
 */
export const CONTRACT_SCALAR_FORMATS: Readonly<Record<string, readonly string[]>> = { string: ["uuid", "date", "date-time", "decimal"], integer: ["int64"], number: ["decimal"], boolean: [] };
const PASCAL = /^[A-Z][A-Za-z0-9]*$/;
const CAMEL = /^[a-z][A-Za-z0-9]*$/;

export function contractSchemaProblems(o: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const schemas = o["schemas"];
  const names = new Set<string>();
  if (schemas !== undefined) {
    if (typeof schemas !== "object" || schemas === null || Array.isArray(schemas)) problems.push(`"schemas" must be an object of named types`);
    else for (const n of Object.keys(schemas)) { if (!PASCAL.test(n)) problems.push(`schema name "${n}" must be PascalCase`); names.add(n); }
  }
  const type = (t: unknown, where: string, scalarOnly = false): void => {
    if (typeof t !== "object" || t === null || Array.isArray(t)) { problems.push(`${where}: a type must be an object`); return; }
    const x = t as Record<string, unknown>;
    if (x["nullable"] !== undefined && typeof x["nullable"] !== "boolean") problems.push(`${where}: "nullable" must be true or false`);
    if (x["$ref"] !== undefined) {
      if (scalarOnly) problems.push(`${where}: only string, integer, number and boolean are allowed here`);
      else if (typeof x["$ref"] !== "string" || !names.has(x["$ref"].replace(/^#\/schemas\//, ""))) problems.push(`${where}: "$ref" ${JSON.stringify(x["$ref"])} names no schema of this contract`);
      return;
    }
    const k = x["type"];
    if (k === "array") {
      if (scalarOnly) problems.push(`${where}: only string, integer, number and boolean are allowed here`);
      else type(x["items"], `${where}.items`);
      return;
    }
    if (typeof k !== "string" || !(k in CONTRACT_SCALAR_FORMATS)) { problems.push(`${where}: "type" must be string, integer, number, boolean or array, or use "$ref"`); return; }
    if (x["format"] !== undefined && !CONTRACT_SCALAR_FORMATS[k]!.includes(String(x["format"]))) problems.push(`${where}: format ${JSON.stringify(x["format"])} is not supported for ${k}`);
  };
  if (schemas && typeof schemas === "object" && !Array.isArray(schemas)) {
    for (const [n, raw] of Object.entries(schemas as Record<string, unknown>)) {
      const s = raw as Record<string, unknown> | null;
      if (!s || typeof s !== "object") { problems.push(`schema "${n}" must be an object`); continue; }
      if (s["type"] === "string" && Array.isArray(s["enum"])) {
        if (!s["enum"].length || !s["enum"].every((v) => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v))) problems.push(`schema "${n}": enum values must be identifiers (letters, digits, _)`);
        continue;
      }
      if (s["type"] !== "object" || typeof s["properties"] !== "object" || s["properties"] === null || Array.isArray(s["properties"])) { problems.push(`schema "${n}" must be { "type": "object", "properties": {...} } or a string enum`); continue; }
      const props = s["properties"] as Record<string, unknown>;
      for (const [p, t] of Object.entries(props)) { if (!CAMEL.test(p)) problems.push(`schema "${n}": property "${p}" must be camelCase`); type(t, `schema "${n}".${p}`); }
      if (s["required"] !== undefined && (!Array.isArray(s["required"]) || !s["required"].every((r) => typeof r === "string" && r in props))) problems.push(`schema "${n}": "required" must list properties of the schema`);
    }
  }
  const ops = Array.isArray(o["operations"]) ? (o["operations"] as Array<Record<string, unknown> | null>) : [];
  for (const op of ops) {
    if (!op || typeof op["id"] !== "string") continue;
    const at = `operation "${op["id"]}"`;
    if (op["request"] !== undefined) type(op["request"], `${at}.request`);
    if (op["response"] !== undefined) type(op["response"], `${at}.response`);
    if (op["query"] !== undefined) {
      if (typeof op["query"] !== "object" || op["query"] === null || Array.isArray(op["query"])) problems.push(`${at}.query must be an object of parameters`);
      else for (const [q, t] of Object.entries(op["query"] as Record<string, unknown>)) { if (!CAMEL.test(q)) problems.push(`${at}.query: "${q}" must be camelCase`); type(t, `${at}.query.${q}`, true); }
    }
  }
  return problems;
}

