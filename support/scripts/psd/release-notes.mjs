// The "what is in this release" part of RELEASE-NOTES.md: the CHANGELOG.md entry of the release label, so the notes shipped with a
// build always describe that build. A label without its own CHANGELOG entry is an error, never a silent fallback to older text.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The body of the `## <label>` entry of CHANGELOG.md (heading line excluded, trailing blank lines trimmed). */
export function changelogEntry(repo, label) {
  const lines = readFileSync(join(repo, "CHANGELOG.md"), "utf8").split(/\r?\n/);
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const start = lines.findIndex((l) => new RegExp(`^## ${esc}(\\s|$)`).test(l));
  if (start < 0) throw new Error(`CHANGELOG.md has no "## ${label}" entry: write the release's entry before building it`);
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  const body = lines.slice(start + 1, end).join("\n").trim();
  if (!body) throw new Error(`the CHANGELOG.md entry of ${label} is empty`);
  return { title: lines[start].replace(/^## /, "").trim(), body };
}

/** Fills the release-notes template: {{LABEL}}, {{ZIP}}, {{ZIP_SHA256}}, {{FINGERPRINT}}, {{CHANGES}} (the CHANGELOG entry). */
export function renderReleaseNotes(template, { repo, label, values = {} }) {
  let text = template.replaceAll("{{LABEL}}", label);
  for (const [k, v] of Object.entries(values)) text = text.replaceAll(`{{${k}}}`, v ?? "");
  if (text.includes("{{CHANGES}}")) text = text.replace("{{CHANGES}}", changelogEntry(repo, label).body);
  const left = /\{\{[A-Z0-9_]+\}\}/.exec(text);
  if (left) throw new Error(`release notes template: ${left[0]} was not filled`);
  return text;
}
