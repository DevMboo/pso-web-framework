import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadWrittenPages } from "../src/portal/content.ts";
import { MISSING_CAPABILITIES } from "../src/unimplemented.ts";

/**
 * The page-status rule ("Page status" in support/docs/documentation-authoring.md). "Partial" once had no definition: 34 pages carried it,
 * several for capabilities that existed, half with no reason, and the same gap made one page partial and another not. The rule:
 * a missing capability has exactly one home page, which is partial and names it under "Not implemented:"; limits of validation,
 * distribution or design never make a page partial.
 */
const pages = loadWrittenPages();
/** The first `> [!STATUS]` callout of a page, as plain text, or "" when the page has none. */
const statusNote = (md: string): string => {
  const lines = md.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === "> [!STATUS]");
  if (i < 0) return "";
  const out: string[] = [];
  for (let j = i + 1; j < lines.length && lines[j]!.startsWith(">"); j++) out.push(lines[j]!.replace(/^>\s?/, ""));
  return out.join("\n");
};

test("every status value is one of implemented, partial, planned: an unknown value stops the build instead of reading as implemented", () => {
  const root = mkdtempSync(join(tmpdir(), "pso-docs-status-"));
  try {
    mkdirSync(join(root, "x"));
    writeFileSync(join(root, "x", "page.md"), "---\ntitle: A page\nstatus: stable\n---\nBody.\n");
    assert.throws(() => loadWrittenPages(root), /x\/page\.md: status "stable" is not one of implemented, partial, planned/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a partial page names what is missing; a page that is not partial never says something of its own is not implemented", () => {
  const problems: string[] = [];
  for (const p of pages) {
    const note = statusNote(p.markdown);
    const missing = /\*\*Not implemented:\*\*/.test(note);
    if (p.status === "partial" && !missing) problems.push(`${p.id}: partial without a "**Not implemented:**" line in its status note`);
    if (p.status !== "partial" && missing) problems.push(`${p.id}: ${p.status}, but its status note has "**Not implemented:**" (make it partial, or move the gap to its home page)`);
  }
  assert.deepEqual(problems, []);
});

test("the partial pages are exactly the home pages of the capabilities listed as missing in unimplemented.ts", () => {
  const partial = pages.filter((p) => p.status === "partial").map((p) => p.id).sort();
  const homes = [...new Set(MISSING_CAPABILITIES.map((m) => m.page))].sort();
  const ids = new Set(pages.map((p) => p.id));
  assert.deepEqual(homes.filter((h) => !ids.has(h)), [], "every listed home page exists");
  assert.deepEqual(partial, homes, "partial pages and missing capabilities are kept in step: implement a capability, remove it from the list and the page's label together");
});

test("status notes use only the fixed lead-ins for limits, so a reader can tell a missing feature from an untested environment", () => {
  const problems: string[] = [];
  for (const p of pages) {
    const note = statusNote(p.markdown);
    for (const m of note.matchAll(/\*\*([A-Z][a-z]+(?: [a-z]+)*):\*\*/g)) {
      if (!["Not implemented", "Not validated", "Distribution", "By design"].includes(m[1]!)) problems.push(`${p.id}: unknown lead-in "**${m[1]}:**"`);
    }
  }
  assert.deepEqual(problems, []);
});
