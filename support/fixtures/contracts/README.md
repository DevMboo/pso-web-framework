# support/fixtures/contracts/

Language-neutral contract data. The TypeScript implementation and the Java starters read the **same files** and must reach the same verdict, so these stay in the repository and are shared, not copied.

| Directory | Contract | TypeScript test | Java test |
|---|---|---|---|
| `jwt/` | pre-signed JWT cases (throwaway key, public JWK only); regenerate with `node support/scripts/gen-jwt-fixtures.mjs` | `packages/security/test/conformance.test.ts` | `JwtConformanceTests` |
| `problem/` | the RFC 9457 error catalog | `packages/cli/test/problem.test.ts` | `ProblemsTests`, `ProblemTests` |
| `ratelimit/` | token-bucket decisions | `packages/cli/test/ratelimit.test.ts` | `RateLimitContractTests` |
| `conformance/` | authorization, correlation id, liveness | `packages/cli/test/conformance-http.test.ts` | `AuthorizationConformanceTests`, `ConformanceHttpTests` |
| `dispatch/` | event envelopes, schemas, signatures | `packages/dispatch/test/core.test.ts`, `trust.test.ts` | `pso-dispatch-test` |
| `dispatch/delayed-retry.json` | delayed redelivery: retry topology names, delays and tiers, attempt headers, configuration | `packages/dispatch/test/delayed-retry.test.ts` | `DelayedRetryTests` (also the .NET, PHP and Python SDK tests) |
| `revocation/` | token revocation list (file format, verdicts, invalid files) | `packages/security/test/token-checks.test.ts` | `TokenChecksTests` (also the .NET, PHP and Python SDK tests) |
| `channels/` | channel envelope | `packages/channels/test/fixture.test.ts` | `ChannelsPublishingTests` |

Java tests resolve these paths relative to their module directory (`../../../support/fixtures/contracts/<name>/...`).
