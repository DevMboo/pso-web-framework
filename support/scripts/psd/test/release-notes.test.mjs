import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { changelogEntry, renderReleaseNotes } from "../release-notes.mjs";

const repo = resolve(new URL("../../../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const fake = (changelog) => { const d = mkdtempSync(join(tmpdir(), "pso-notes-")); dirs.push(d); writeFileSync(join(d, "CHANGELOG.md"), changelog); return d; };
const template = readFileSync(join(repo, "support", "scripts", "psd", "release-files", "RELEASE-NOTES-ALPHA.md"), "utf8");
const values = { ZIP: "PSO-Web-1.2.0-rc.1-win-x64-portable.zip", ZIP_SHA256: "a".repeat(64), FINGERPRINT: "b".repeat(64) };

test("the notes of a build carry that build's CHANGELOG entry, never another release's", () => {
  const d = fake("# Changelog\n\n## 1.2.0-rc.1 — New things\n\nFirst candidate.\n\n### Added\n- one\n\n## 1.1.0 — Old things\n\n- old\n");
  const notes = renderReleaseNotes(template, { repo: d, label: "1.2.0-rc.1", values });
  assert.match(notes, /^# PSO Web 1\.2\.0-rc\.1/);
  assert.match(notes, /First candidate\.\n\n### Added\n- one/);
  assert.doesNotMatch(notes, /Old things|- old|alpha\.1/);
  assert.doesNotMatch(notes, /\{\{[A-Z0-9_]+\}\}/, "every placeholder is filled");
});

test("a label without its CHANGELOG entry, or a placeholder left unfilled, stops the build", () => {
  const d = fake("# Changelog\n\n## 1.1.0 — Old\n\n- old\n");
  assert.throws(() => changelogEntry(d, "1.2.0-rc.1"), /no "## 1\.2\.0-rc\.1" entry/);
  assert.throws(() => changelogEntry(d, "1.1"), /no "## 1\.1" entry/, "a prefix of another label does not match");
  const ok = fake("# Changelog\n\n## 1.2.0-rc.1\n\n- x\n");
  assert.throws(() => renderReleaseNotes(template, { repo: ok, label: "1.2.0-rc.1", values: { ZIP: "z" } }), /was not filled/);
});

test("the repository's own CHANGELOG has the entry of the release being prepared", () => {
  const { title, body } = changelogEntry(repo, "0.3.0-rc.1");
  assert.match(title, /^0\.3\.0-rc\.1 /);
  assert.doesNotMatch(body, /in preparation|not published yet/i, "the entry reads as release notes");
});
