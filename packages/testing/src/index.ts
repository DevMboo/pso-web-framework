// @pso/testing: PSO Testing for TypeScript projects. The main entry has no framework dependency; PSO-aware utilities live in subpaths:
//   @pso/testing/http           UpstreamClient double, response and RFC 9457 assertions        (orchestrators, Node services)
//   @pso/testing/security       test-only token issuer and identities
//   @pso/testing/dispatch       the real Dispatch runtime on the test adapter, envelope assertions
//   @pso/testing/contracts      schema and compatibility assertions
//   @pso/testing/channels       Channels publisher and browser facade doubles
//   @pso/testing/observability  captured logs, correlation id, traceparent
//   @pso/testing/fixtures       temp directories, environment, fixed clock, sequences
//   @pso/testing/frontend       FEI and MEI harnesses (real context, lifecycle contract, shell runtime)
//   @pso/testing/dom | react | vue | angular   component testing; /register and /reporter are used by `pso test`
export { PsoAssertionError, assertSame, assertEquals, assertMatches, assertContains, assertThrows, assertRejects, assertJson, pending } from "./assert.ts";
export { diffValues, diffLines, redact, show, type Difference } from "./diff.ts";
