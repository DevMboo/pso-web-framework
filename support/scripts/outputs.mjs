// Framework repository outputs (see support/scripts/lib/outputs.mjs):
//   node support/scripts/outputs.mjs status            size and entries of every outputs/<kind>
//   node support/scripts/outputs.mjs clean [kind...]   removes regenerable outputs only (builds, coverage, logs, temp); retained kinds are refused
//   node support/scripts/outputs.mjs path <kind> [..]  prints the resolved directory (for shell scripts and CI)
import { OUTPUTS, REGENERABLE, clean, outputPath, status } from "./lib/outputs.mjs";

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "status") {
  console.log(`outputs: ${OUTPUTS}`);
  for (const s of status()) console.log(`  ${s.kind.padEnd(13)} ${String(s.entries).padStart(4)} entries  ${(s.bytes / 1048576).toFixed(1).padStart(9)} MB  ${s.regenerable ? "regenerable" : "retained"}`);
} else if (cmd === "clean") {
  try { const removed = clean(rest.length ? rest : REGENERABLE); console.log(removed.length ? removed.map((r) => `removed ${r}`).join("\n") : "nothing to clean"); }
  catch (e) { console.error(e.message); process.exit(2); }
} else if (cmd === "path" && rest[0]) {
  console.log(outputPath(rest[0], ...rest.slice(1)));
} else {
  console.error("usage: node support/scripts/outputs.mjs status | clean [builds|coverage|logs|temp ...] | path <kind> [parts...]");
  process.exit(2);
}
