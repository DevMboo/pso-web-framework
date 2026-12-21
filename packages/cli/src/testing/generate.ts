// `pso make:test <Target>`: a test of an EXISTING component, in the native place and syntax of its project. The generator finds the
// component (an ambiguous or unknown name is refused), writes Arrange / Act / Assert scenarios with the right imports, and never invents
// business rules: a scenario it cannot know is PENDING (reported incomplete by pso test, never passed). Existing files are never replaced.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { str } from "../args.ts";
import { reportWrites, requireWorkspace, type Command } from "../commands.ts";
import { CliError, writeFiles } from "../fsx.ts";
import type { TestTarget } from "./adapters.ts";
import { selectTargets } from "./engine.ts";
import { CATEGORIES, type Category } from "./report.ts";

const SKIP = new Set(["node_modules", "vendor", "target", "bin", "obj", ".venv", ".pso", "dist", ".git", "__pycache__", "migrations", ".test-dist", "build"]);
function walk(dir: string, ext: RegExp, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, ext, out); else if (ext.test(e.name)) out.push(p);
  }
  return out;
}
const kebab = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/[_\s]+/g, "-").toLowerCase();
const snake = (s: string): string => kebab(s).replace(/-/g, "_");
const posix = (p: string): string => p.split(sep).join("/");
const relImport = (from: string, to: string): string => { const r = posix(relative(dirname(from), to)); return r.startsWith(".") ? r : `./${r}`; };

interface Found { file: string; text: string; methods: string[]; exported?: "default" | "named" }

function find(t: TestTarget, name: string): Found {
  const runtime = t.kind === "fei" || t.kind === "mei" ? `frontend-${t.framework}` : t.runtime;
  const spec: Record<string, { dirs: string[]; ext: RegExp; decl: (n: string) => RegExp; methods: RegExp }> = {
    "spring-boot": { dirs: ["src/main/java"], ext: /\.java$/, decl: (n) => new RegExp(`\\b(class|record|interface|enum)\\s+${n}\\b`), methods: /^\s+public\s+(?!class|record|interface|static\s+class)[\w<>,?\s[\]]+?\s+(\w+)\s*\(/gm },
    dotnet: { dirs: ["src"], ext: /\.cs$/, decl: (n) => new RegExp(`\\b(class|record|struct|interface)\\s+${n}\\b`), methods: /^\s+public\s+(?:async\s+|static\s+|virtual\s+|override\s+)*[\w<>,?\s[\]]+?\s+(\w+)\s*\(/gm },
    laravel: { dirs: ["app"], ext: /\.php$/, decl: (n) => new RegExp(`\\bclass\\s+${n}\\b`), methods: /public\s+(?:static\s+)?function\s+(\w+)\s*\(/g },
    fastapi: { dirs: ["app"], ext: /\.py$/, decl: (n) => new RegExp(`^(class\\s+${n}\\b|(async\\s+)?def\\s+${n}\\b|(async\\s+)?def\\s+${snake(n)}\\b)`, "m"), methods: /^\s{4}(?:async\s+)?def\s+([a-z]\w*)\s*\(/gm },
    django: { dirs: ["."], ext: /\.py$/, decl: (n) => new RegExp(`^(class\\s+${n}\\b|(async\\s+)?def\\s+${n}\\b|(async\\s+)?def\\s+${snake(n)}\\b)`, "m"), methods: /^\s{4}(?:async\s+)?def\s+([a-z]\w*)\s*\(/gm },
    rust: { dirs: ["src"], ext: /\.rs$/, decl: (n) => new RegExp(`^\\s*pub\\s+(?:struct|enum|trait|(?:async\\s+)?fn)\\s+(?:${n}|${snake(n)})\\b`, "m"), methods: /^\s{4}pub\s+(?:async\s+)?fn\s+([a-z]\w*)\s*[<(]/gm },
    node: { dirs: ["src"], ext: /\.ts$/, decl: (n) => new RegExp(`export\\s+(default\\s+)?(class|function|const|async\\s+function)\\s+${n}\\b`), methods: /^\s{2}(?:public\s+|async\s+)*(?!constructor\b)([a-z]\w*)\s*\(/gm },
    "frontend-react": { dirs: ["src"], ext: /\.tsx?$/, decl: (n) => new RegExp(`export\\s+(default\\s+)?(function|const|class)\\s+${n}\\b|^function\\s+${n}\\b`, "m"), methods: /$^/g },
    "frontend-vue": { dirs: ["src"], ext: /\.(vue|ts)$/, decl: (n) => new RegExp(`export\\s+(default\\s+)?(function|const|class)\\s+${n}\\b`), methods: /$^/g },
    "frontend-angular": { dirs: ["src"], ext: /\.ts$/, decl: (n) => new RegExp(`export\\s+(default\\s+)?class\\s+${n}\\b`), methods: /^\s{2}(?:protected\s+|public\s+)?(?:async\s+)?(?!constructor\b)([a-z]\w*)\s*\(/gm },
  };
  const s = spec[runtime] ?? spec["node"]!;
  const files = s.dirs.flatMap((d) => walk(join(t.dir, d), s.ext)).filter((f) => !/[\\/](tests?|__tests__)[\\/]|\.test\.|\.spec\.|Tests?\.(java|cs|php)$|^test_/.test(f));
  const hits: Found[] = [];
  for (const f of files) {
    if (runtime === "frontend-vue" && f.endsWith(".vue")) { if (basename(f, ".vue") === name) hits.push({ file: f, text: readFileSync(f, "utf8"), methods: [], exported: "default" }); continue; }
    const text = readFileSync(f, "utf8");
    const m = s.decl(name).exec(text);
    if (!m) continue;
    const methods = [...new Set([...text.matchAll(s.methods)].map((x) => x[1]!).filter((x) => !["main", "toString", "equals", "hashCode", "__construct", "__init__", "if", "for", "while", "switch", "catch", "return"].includes(x) && x !== name))].slice(0, 20);
    hits.push({ file: f, text, methods, exported: /export\s+default/.test(m[0]) ? "default" : "named" });
  }
  if (!hits.length) throw new CliError(`No component named "${name}" in ${t.name}`, `make:test writes a test of an existing class, function or component of the project (searched ${s.dirs.join(", ")})`);
  if (hits.length > 1) throw new CliError(`"${name}" is ambiguous in ${t.name}: ${hits.length} declarations`, hits.map((h) => posix(relative(t.dir, h.file))).join(", "));
  return hits[0]!;
}

const pendingWhy = (target: string, m: string) => `write the scenario of ${target}.${m}`;
/** "" for unit tests, so ProductService gets ProductServiceTests and ProductServiceIntegrationTests side by side. */
const SUFFIX: Record<Category, string> = { unit: "", integration: "Integration", contract: "Contract", e2e: "EndToEnd" };

function forJava(t: TestTarget, name: string, type: Category): Record<string, string> {
  const f = find(t, name);
  const pkg = /^package\s+([\w.]+);/m.exec(f.text)?.[1] ?? "";
  const methods = f.methods.length ? f.methods : ["behaviour"];
  const integration = type !== "unit";
  const cat = type === "integration" ? "IntegrationTest" : type === "contract" ? "ContractTest" : type === "e2e" ? "EndToEndTest" : undefined;
  const body = `package ${pkg};

import static com.pso.test.PsoAssert.pending;

${cat ? `import com.pso.test.${cat};\n` : ""}import org.junit.jupiter.api.Test;
${integration ? "import org.springframework.beans.factory.annotation.Autowired;\nimport org.springframework.boot.test.context.SpringBootTest;\nimport org.springframework.test.context.ActiveProfiles;\n" : ""}
/**
 * ${type === "unit" ? "Unit" : type === "integration" ? "Integration" : type === "contract" ? "Contract" : "End-to-end"} tests of ${name} (PSO Testing: Arrange, Act, Assert). Generated by pso make:test: every scenario is
 * PENDING (reported as incomplete, never as passed) until you write it. Assert with com.pso.test.PsoAssert or AssertJ.
 */
${cat ? `@${cat}\n` : ""}${integration ? "@SpringBootTest\n@ActiveProfiles(\"test\")\n" : ""}class ${name}${SUFFIX[type]}Tests {
${integration ? `\n    @Autowired\n    ${name} subject;\n` : ""}${methods.map((m) => `
    @Test
    void ${m}() {
        // Arrange: ${integration ? "the data and state this scenario needs" : `a ${name} with test doubles for its collaborators`}
        // Act: call ${m}
        // Assert: PsoAssert.assertStructure(expected, actual)
        pending("${pendingWhy(name, m)}");
    }
`).join("")}}
`;
  return { [join("src", "test", "java", ...pkg.split("."), `${name}${SUFFIX[type]}Tests.java`)]: body };
}

function forDotnet(t: TestTarget, name: string, type: Category): Record<string, string> {
  const f = find(t, name);
  const ns = /^namespace\s+([\w.]+)\s*;/m.exec(f.text)?.[1] ?? "";
  const testsRoot = join(t.dir, "tests");
  const testProject = existsSync(testsRoot) ? readdirSync(testsRoot).find((d) => existsSync(join(testsRoot, d)) && readdirSync(join(testsRoot, d)).some((x) => x.endsWith(".csproj"))) : undefined;
  if (!testProject) throw new CliError(`${t.name} has no test project under tests/`, "pso testing:install, or create tests/<Name>.Tests with xunit.v3");
  const methods = f.methods.length ? f.methods : ["Behaviour"];
  const trait = type === "unit" ? "" : `[Trait("Category", "${type}")]\n`;
  const body = `using Pso.Testing;
using Xunit;
using ${ns};

namespace ${testProject};

/// <summary>${type === "unit" ? "Unit" : type} tests of ${name} (PSO Testing: Arrange, Act, Assert). Generated by pso make:test: every scenario is PENDING
/// (reported as incomplete, never as passed) until you write it and remove the Skip. Assert with PsoAssert or xUnit's Assert.</summary>
${trait}public sealed class ${name}${SUFFIX[type]}Tests
{${methods.map((m) => `
    [Fact(Skip = "incomplete: ${pendingWhy(name, m)}")]
    public void ${m[0]!.toUpperCase()}${m.slice(1)}()
    {
        // Arrange: ${type === "unit" ? `a ${name} with test doubles for its collaborators` : "the host (WebApplicationFactory) and the data this scenario needs"}
        // Act: call ${m}
        // Assert: PsoAssert.Equivalent(expected, actual)
        _ = typeof(${name});
    }
`).join("")}}
`;
  return { [join("tests", testProject, `${name}${SUFFIX[type]}Tests.cs`)]: body };
}

function forLaravel(t: TestTarget, name: string, type: Category): Record<string, string> {
  const f = find(t, name);
  const ns = /^namespace\s+([\w\\]+);/m.exec(f.text)?.[1] ?? "App";
  const dir = type === "unit" ? "Unit" : "Feature";
  const methods = f.methods.filter((m) => m !== "__construct").length ? f.methods.filter((m) => m !== "__construct") : ["behaviour"];
  const body = `<?php

namespace Tests\\${dir};

use ${ns}\\${name};
${type === "unit" ? "" : "use PHPUnit\\Framework\\Attributes\\Group;\n"}use Pso\\Testing\\PsoAssertions;
use Tests\\TestCase;

/** ${type === "unit" ? "Unit" : type} tests of ${name} (PSO Testing: Arrange, Act, Assert). Generated by pso make:test: every scenario is PENDING (reported as incomplete, never as passed) until you write it. */
${type === "unit" ? "" : `#[Group('${type}')]\n`}class ${name}${SUFFIX[type]}Test extends TestCase
{
    use PsoAssertions;
${methods.map((m) => `
    public function test${m[0]!.toUpperCase()}${m.slice(1)}(): void
    {
        // Arrange: ${type === "unit" ? `a ${name} with test doubles for its collaborators` : "the data and state this scenario needs"}
        // Act: call ${m}
        // Assert: $this->assertStructure($expected, $actual)
        $this->assertTrue(class_exists(${name}::class), '${name} is autoloadable');
        $this->pending('${pendingWhy(name, m)}');
    }
`).join("")}}
`;
  return { [join("tests", dir, `${name}${SUFFIX[type]}Test.php`)]: body };
}

function forPython(t: TestTarget, name: string, type: Category): Record<string, string> {
  const f = find(t, name);
  const rel = posix(relative(t.dir, f.file)).replace(/\.py$/, "");
  const mod = rel.replace(/\//g, ".");
  const isClass = new RegExp(`^class\\s+${name}\\b`, "m").test(f.text);
  const symbol = isClass ? name : new RegExp(`def\\s+${name}\\b`).test(f.text) ? name : snake(name);
  const methods = isClass ? (f.methods.length ? f.methods : ["behaviour"]) : [symbol];
  const marker = type === "unit" ? "" : `@pytest.mark.${type}\n`;
  const body = `"""${type === "unit" ? "Unit" : type.charAt(0).toUpperCase() + type.slice(1)} tests of ${name} (PSO Testing: Arrange, Act, Assert). Generated by pso make:test: every scenario is PENDING
(reported as incomplete, never as passed) until you write it. Assert with pso_testing.assert_equals or plain assert actual == expected."""

${marker ? "import pytest\n" : ""}from pso_testing import pending

from ${mod} import ${symbol}
${methods.map((m) => `

${marker}def test_${snake(m)}() -> None:
    # Arrange: ${type === "unit" ? (isClass ? `a ${symbol} with test doubles for its collaborators` : `the input of ${symbol}`) : "the data and state this scenario needs"}
    # Act: call ${isClass ? `${symbol}.${m}` : symbol}
    # Assert: assert_equals(actual, expected)
    assert ${symbol} is not None
    pending("${isClass ? pendingWhy(name, m) : `write the scenarios of ${symbol}`}")
`).join("")}`;
  const testDir = t.runtime === "django" ? join(rel.split("/")[0]!, "tests") : "tests";
  return { [join(testDir, `test_${snake(name)}${type === "unit" ? "" : `_${type}`}.py`)]: body };
}

/** The library crate's name (the template's [lib] name is `app`). */
function rustLib(t: TestTarget): string {
  const toml = existsSync(join(t.dir, "Cargo.toml")) ? readFileSync(join(t.dir, "Cargo.toml"), "utf8") : "";
  const lib = /\[lib\][^[]*?^name\s*=\s*"([^"]+)"/ms.exec(toml)?.[1] ?? /\[package\][^[]*?^name\s*=\s*"([^"]+)"/ms.exec(toml)?.[1] ?? t.name;
  return lib.replace(/-/g, "_");
}

/** A test file of tests/ (each is its own crate); a non-unit category is the module the tests sit in (see the Rust adapter). */
function rustTestFile(doc: string, type: Category, tests: string): string {
  const header = `${doc}\n#![allow(clippy::unwrap_used, clippy::panic, reason = "a test fails by panicking")]\n`;
  if (type === "unit") return `${header}${tests}`;
  return `${header}\n/// The ${type} tests (\`pso test --type ${type}\` selects this module).\nmod ${type} {${tests.replace(/\n(?=.)/g, "\n    ")}}\n`;
}

/** The public methods of `impl Name` blocks (inherent and trait impls), by matching their braces; not the other items of the file. */
function implMethods(text: string, name: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(new RegExp(`^impl(?:<[^>]*>)?\\s+(?:[\\w:]+(?:<[^>]*>)?\\s+for\\s+)?${name}\\b[^{]*\\{`, "gm"))) {
    let depth = 1, i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) { if (text[i] === "{") depth++; else if (text[i] === "}") depth--; }
    for (const x of text.slice(m.index, i).matchAll(/^\s{4}pub\s+(?:async\s+)?fn\s+([a-z]\w*)\s*[<(]/gm)) out.push(x[1]!);
  }
  return [...new Set(out)].slice(0, 20);
}

function forRust(t: TestTarget, name: string, type: Category): Record<string, string> {
  const f = find(t, name);
  const rel = posix(relative(join(t.dir, "src"), f.file)).replace(/\.rs$/, "").replace(/(^|\/)(mod|lib)$/, "");
  const path = [rustLib(t), ...rel.split("/").filter(Boolean)].join("::");
  const isType = new RegExp(`pub\\s+(struct|enum|trait)\\s+${name}\\b`).test(f.text);
  const symbol = isType ? name : snake(name);
  const own = isType ? implMethods(f.text, name) : [];
  const methods = isType ? (own.length ? own : ["behaviour"]) : [symbol];
  const kind = type === "unit" ? "Unit" : type.charAt(0).toUpperCase() + type.slice(1);
  const doc = `//! ${kind} tests of \`${name}\` (PSO Testing: Arrange, Act, Assert). Generated by pso make:test: every scenario is PENDING (ignored with
//! the reason "PENDING ...", reported as incomplete, never as passed) until you write it; then remove its #[ignore].`;
  const tests = methods.map((m) => `
#[test]
#[ignore = "PENDING: ${isType ? pendingWhy(name, m) : `write the scenarios of ${symbol}`}"]
fn ${snake(m)}() {
    // Arrange: ${type === "unit" ? (isType ? `a ${symbol} with the data this scenario needs` : `the input of ${symbol}`) : "the data and state this scenario needs"}
    // Act: call ${path}::${isType ? `${symbol}::${m}` : symbol}
    // Assert: assert_eq!(actual, expected);
}
`).join("");
  return { [join("tests", `${snake(name)}${type === "unit" ? "" : `_${type}`}.rs`)]: rustTestFile(doc, type, tests) };
}

function forNode(t: TestTarget, name: string, type: Category): Record<string, string> {
  const f = find(t, name);
  const testsDir = t.kind === "fei" || t.kind === "mei" ? "test" : "tests";
  const file = join(t.dir, testsDir, `${kebab(name)}${type === "unit" ? "" : `.${type}`}.test.ts`);
  // The project's own tests import without an extension (the PSO register hook resolves it); a .vue file keeps its extension.
  const imp = f.file.endsWith(".vue") ? relImport(file, f.file) : relImport(file, f.file).replace(/\.tsx?$/, "");
  const importLine = f.exported === "default" ? `import ${name} from "${imp}";` : `import { ${name} } from "${imp}";`;
  const header = `// ${type === "unit" ? "Unit" : type} tests of ${name} (PSO Testing: Arrange, Act, Assert). Generated by pso make:test: every scenario is PENDING
// (reported as incomplete, never as passed) until you write it.`;
  let body: string;
  if (t.kind === "fei" || t.kind === "mei") {
    const render = t.framework === "react"
      ? { imports: `import { createElement } from "react";\nimport { MemoryRouter } from "react-router-dom";\nimport { renderWithPso } from "@pso/testing/react";`, act: `const view = renderWithPso(createElement(MemoryRouter, null, createElement(${name})), { scopes: [] });`, el: "view.container" }
      : t.framework === "vue"
        ? { imports: `import { mountWithPso } from "@pso/testing/vue";`, act: `const { wrapper, ready } = mountWithPso(${name}, { scopes: [], route: "/" });\n  await ready;`, el: "wrapper.element" }
        : { imports: `import "@angular/compiler";\nimport { createWithPso } from "@pso/testing/angular";`, act: `const { fixture } = await createWithPso(${name}, { scopes: [] });`, el: "fixture.nativeElement" };
    body = `import "@pso/testing/dom";
import { test } from "node:test";
import assert from "node:assert/strict";
import { pending } from "@pso/testing";
${render.imports}
${importLine}

${header}
test("${name} renders for a signed-in user", async (t) => {
  // Arrange: the PSO context (user, scopes, API answers on a FakeBackend) the component needs
  // Act
  ${render.act}
  // Assert: what a person sees (textOf, screen queries); then remove the pending line
  assert.ok(${render.el}, "${name} rendered an element");
  pending(t, "describe what ${name} shows");
});
`;
  } else {
    const isClass = new RegExp(`class\\s+${name}\\b`).test(f.text);
    const methods = isClass ? (f.methods.length ? f.methods : ["behaviour"]) : [""];
    body = `import { test } from "node:test";
import { pending } from "@pso/testing";
import { fakeUpstreams } from "@pso/testing/http";
${importLine}

${header} Collaborators are test doubles: fakeUpstreams() for UpstreamClient.
${methods.map((m) => `
test("${m ? `${name}.${m}` : name}", (t) => {
  // Arrange: ${m ? `const upstream = fakeUpstreams().on("<service>", "GET", "/<path>").reply(200, { ... });` : `the input of ${name}`}
  // Act: call ${m || name}
  // Assert: assertEquals(actual, expected) from @pso/testing
  void fakeUpstreams; void ${name};
  pending(t, "${m ? pendingWhy(name, m) : `write the scenarios of ${name}`}");
});
`).join("")}`;
  }
  return { [relative(t.dir, file)]: body };
}

/** A contract test of a declared Dispatch event: its declaration exists with a schema (a real check), payload scenarios pending. */
function forEventContract(t: TestTarget, event: string): Record<string, string> {
  const dirs = t.runtime === "spring-boot" ? ["src/main/resources/dispatch"] : ["dispatch"];
  const decl = dirs.flatMap((d) => walk(join(t.dir, d), /\.events\.json$/)).find((f) => (JSON.parse(readFileSync(f, "utf8")) as { events?: Array<{ name: string }> }).events?.some((e) => e.name === event));
  if (!decl) throw new CliError(`The event "${event}" is not declared in ${t.name}`, "Declare it first: pso make:dispatch-event <event> --service <name>");
  const file = posix(relative(t.dir, decl)).replace(/^src\/main\/resources\//, "");
  const cls = event.split(/[.-]/).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join("");
  if (t.runtime === "fastapi" || t.runtime === "django") {
    return { [join(t.runtime === "django" ? "." : "", "tests", `test_contract_${snake(event.replace(/\./g, "_"))}.py`)]: `"""Contract test of the Dispatch event ${event} (PSO Testing). Generated by pso make:test."""

import json
from pathlib import Path

import pytest

from pso_testing import pending

DECLARATION = Path(__file__).resolve().parents[1] / ${JSON.stringify(posix(relative(t.dir, decl)))}


@pytest.mark.contract
def test_${snake(event.replace(/\./g, "_"))}_is_declared_with_a_schema() -> None:
    events = {e["name"]: e for e in json.loads(DECLARATION.read_text(encoding="utf-8"))["events"]}
    assert ${JSON.stringify(event)} in events
    assert events[${JSON.stringify(event)}].get("schema"), "the event declares its payload schema"


@pytest.mark.contract
def test_${snake(event.replace(/\./g, "_"))}_payload_examples() -> None:
    pending("add payload examples the consumers rely on, and check them against the schema")
` };
  }
  if (t.runtime === "rust") {
    const fn = snake(event.replace(/\./g, "_"));
    const tests = `
use pso_json::Value;

#[test]
fn ${fn}_is_declared_with_a_schema() {
    let text = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/${posix(relative(t.dir, decl))}")).unwrap();
    let doc = pso_json::parse(&text).unwrap();
    let events = doc.get("events").and_then(Value::as_array).unwrap();
    let event = events.iter().find(|e| e.get("name").and_then(Value::as_str) == Some("${event}"));
    assert!(event.is_some(), "${event} is declared");
    assert!(event.and_then(|e| e.get("schema")).is_some(), "${event} declares its payload schema");
}

#[test]
#[ignore = "PENDING: add payload examples the consumers rely on, and check them against the schema"]
fn ${fn}_payload_examples() {}
`;
    return { [join("tests", `contract_${fn}.rs`)]: rustTestFile(`//! Contract test of the Dispatch event ${event} (PSO Testing). Generated by pso make:test.`, "contract", tests) };
  }
  if (t.runtime === "spring-boot") {
    const pkg = (() => { const app = walk(join(t.dir, "src", "main", "java"), /Application\.java$/)[0]; return app ? /^package\s+([\w.]+);/m.exec(readFileSync(app, "utf8"))?.[1] ?? "" : ""; })();
    return { [join("src", "test", "java", ...pkg.split("."), `${cls}ContractTests.java`)]: `package ${pkg};

import static com.pso.test.PsoAssert.pending;
import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.pso.test.ContractTest;
import org.junit.jupiter.api.Test;

/** Contract test of the Dispatch event ${event} (PSO Testing). Generated by pso make:test. */
@ContractTest
class ${cls}ContractTests {

    @Test
    void theEventIsDeclaredWithItsSchema() throws Exception {
        JsonNode events = new ObjectMapper().readTree(getClass().getResourceAsStream("/${file}")).get("events");
        JsonNode decl = null;
        for (JsonNode e : events) {
            if (${JSON.stringify(event)}.equals(e.path("name").asText())) {
                decl = e;
            }
        }
        assertThat(decl).as("${event} is declared").isNotNull();
        assertThat(decl.has("schema")).as("${event} declares its payload schema").isTrue();
    }

    @Test
    void payloadExamples() {
        pending("add payload examples the consumers rely on, and check them against the schema");
    }
}
` };
  }
  throw new CliError(`Contract tests of events are generated for Spring Boot, FastAPI, Django and Rust services in this version`, "For the other runtimes, use pso make:test <Component> --type contract (a pending skeleton) and the contract assertions of your PSO testing library");
}

export const MAKE_TEST_COMMANDS: Record<string, Command> = {
  "make:test": {
    usage: "pso make:test <Component|event.name> [--service name] [--orchestrator name] [--fei name] [--mei name] [--type unit|integration|contract|e2e] [--dry-run] [--force] [--json]",
    summary: "Write a test of an existing component (or, with --type contract, of a declared Dispatch event) in the project's native test framework; unknown scenarios are generated as pending",
    next: "pso test --filter <Component> runs it; pending scenarios are reported as incomplete until you write them",
    run(ctx) {
      const { root, config } = requireWorkspace(ctx);
      const name = ctx.positionals[0];
      if (!name) throw new CliError("Name the component to test", "pso make:test ProductService --service catalog");
      const type = (str(ctx.flags["type"]) ?? "unit") as Category;
      if (!(CATEGORIES as readonly string[]).includes(type)) throw new CliError(`Unknown --type "${type}"`, `Use ${CATEGORIES.join(", ")}`);
      const sel = { ...(str(ctx.flags["service"]) ? { service: str(ctx.flags["service"])! } : {}), ...(str(ctx.flags["orchestrator"]) ? { orchestrator: str(ctx.flags["orchestrator"])! } : {}), ...(str(ctx.flags["fei"]) ? { fei: str(ctx.flags["fei"])! } : {}), ...(str(ctx.flags["mei"]) ? { mei: str(ctx.flags["mei"])! } : {}) };
      if (Object.keys(sel).length !== 1) throw new CliError("Say which project: one of --service, --orchestrator, --fei, --mei");
      let t: TestTarget;
      try { t = selectTargets(root, config, sel)[0]!; } catch (e) { throw new CliError((e as Error).message, (e as { hint?: string }).hint); }
      if (!/^[A-Za-z_][\w.-]*$/.test(name)) throw new CliError(`Invalid name "${name}"`, "A class, function or component name (or a dotted event name with --type contract)");
      const files = type === "contract" && name.includes(".") ? forEventContract(t, name)
        : t.runtime === "spring-boot" ? forJava(t, name, type) : t.runtime === "dotnet" ? forDotnet(t, name, type) : t.runtime === "laravel" ? forLaravel(t, name, type)
          : t.runtime === "fastapi" || t.runtime === "django" ? forPython(t, name, type) : t.runtime === "rust" ? forRust(t, name, type) : forNode(t, name, type);
      if (type === "e2e" && (t.kind === "fei" || t.kind === "mei")) ctx.print("note: browser end-to-end tests run against a deployed stack (see pso docs testing/categories); this file runs in the component harness");
      const results = writeFiles(t.dir, files, { dryRun: ctx.flags["dry-run"] === true, force: ctx.flags["force"] === true });
      return reportWrites(ctx, results);
    },
  },
};
