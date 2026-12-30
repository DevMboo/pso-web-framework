import { log, StartupError } from "@pso/http";

/** Start-up is refused: nothing listens. Every problem is logged with its stable code, and the error carries them all. */
export function refuse(what: string, issues: ReadonlyArray<{ code: string; message: string }>): never {
  for (const i of issues) log("error", what, { component: "startup", code: i.code, detail: i.message });
  throw new StartupError(`${what}:\n - ${issues.map((i) => i.message).join("\n - ")}\nnothing was started`, issues.map((i) => ({ code: i.code, message: i.message, severity: "error" as const })));
}
