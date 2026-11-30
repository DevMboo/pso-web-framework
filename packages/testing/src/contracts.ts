// PSO contract testing: payloads against the shared JSON schemas, and schema evolution against the declared compatibility, with the
// same validator the Dispatch runtime uses at publish and consume time. A contract failure is reported as PSO_TEST_CONTRACT_MISMATCH.
import { compatibilityProblems, validate, type Compatibility, type Schema } from "@pso/dispatch";
import { PsoAssertionError } from "./assert.ts";

/** The value satisfies the schema. Each violation is a difference at its JSON path. */
export function assertSchema(value: unknown, schema: Schema, message = "the value does not satisfy its contract"): void {
  const problems = validate(schema, value);
  if (!problems.length) return;
  throw new PsoAssertionError({
    message, expected: "a value that satisfies the schema", actual: value, operator: "schema", code: "PSO_TEST_CONTRACT_MISMATCH", stackStart: assertSchema,
    differences: problems.slice(0, 50).map((p) => { const m = /^(\$[^\s:]*)[:\s]+(.*)$/.exec(p); return { path: m?.[1] ?? "$", kind: "changed" as const, expected: m?.[2] ?? p }; }),
  });
}

/** A new version of a schema keeps the declared compatibility with the previous one (backward, forward or full). */
export function assertCompatible(previous: Schema, next: Schema, mode: Compatibility = "full", message = `the new schema breaks ${mode} compatibility`): void {
  const problems = compatibilityProblems(previous, next, mode);
  if (!problems.length) return;
  throw new PsoAssertionError({
    message, expected: `${mode} compatibility`, actual: problems, operator: "compatible", code: "PSO_TEST_CONTRACT_MISMATCH", stackStart: assertCompatible,
    differences: problems.slice(0, 50).map((p) => ({ path: /^\$\S*/.exec(p)?.[0] ?? "$", kind: "changed" as const, actual: p })),
  });
}
