# Writing PSO Web documentation

This guide is for maintainers of the English portal in `packages/cli/docs`. A page is useful when a reader can predict what a command changes, run the example, recognize its result and diagnose a different result.

## Choose the page's job

- **Tutorial:** takes a reader from stated prerequisites to a working, checked outcome. Include every file and registration needed for that outcome, or link to one named prerequisite procedure before the first command.
- **How-to:** solves one task for a reader who already has a workspace. State the starting state and the observable finish.
- **Concept:** explains the model and why PSO uses it. Use a small, accurate example to make the idea concrete; do not present it as a runnable project unless it is one.
- **Reference:** defines the accepted syntax, defaults, side effects, failure modes and version limits. Generate facts from source where practical.
- **Decision:** compares conditions and consequences, then points to the implementation path for each choice.

## Write a runnable path

For a hands-on page, use this order where it applies:

1. **Outcome:** name the endpoint, file, message or deployed state the reader will have.
2. **Starting state:** versions, tools, workspace, service, broker, database and keys. Distinguish required from optional.
3. **Commands and files:** show the working directory and complete imports. Mark generated files separately from files the reader creates or edits.
4. **Why this step exists:** explain the responsibility of each file before moving to the next layer.
5. **Run:** show the exact command and which process stays running.
6. **Observe:** show status, headers, body, logs, broker entry or database row, as appropriate. Name which values vary between runs.
7. **Verify:** give a command or request that distinguishes success from a merely valid declaration.
8. **Failure:** give the symptom, likely cause, check and recovery step for the failures a reader is likely to encounter.
9. **Next change:** show one meaningful variation and the production boundary.

A tutorial that leaves out required source files or configuration should say what it is: an overview or a partial exercise. A code block alone does not establish that the example works.

## Keep claims tied to evidence

- Use `evidence="verified"` only for output captured from a run or asserted by a relevant test. Keep an HTTP exchange internally consistent: a correlation ID in the response header must match the one in its error body.
- Use `evidence="expected"` for an outcome inferred from code or a contract that has not been captured. Say what can vary.
- Use `evidence="illustrative"` for placeholders and teaching shapes. Never use a real-looking token, hostname or success log to imply the sample was run.
- Use a `log` fence for readable log excerpts and `jsonl` for one JSON log object per line. Keep the level word (`INFO`, `WARN`, `ERROR`, etc.) or JSON `level` field in the text; the portal adds colour and a visible warning/error edge without changing copied output.
- Explain what a static command proves. `pso validate` checks declarations; it does not prove a service is healthy or that a database transaction succeeds.
- Keep security and database checks at their owning service even when the gateway performs an early check.

## Page status

Every page has `status:` in its front matter, one of three values. Any other value, `stable` included, fails the portal build.

| Status | Means | The reader sees |
|---|---|---|
| `implemented` (default) | Everything the page tells the reader to use exists in this version and is covered by the repository's tests. | No badge |
| `partial` | A capability that belongs to the page's **own subject** is missing in this version, and its absence is not a recorded design decision. | "Partial" in the navigation and a warning that points to the status note |
| `planned` | The page describes a design; none of it exists yet. | "Not implemented" |

**One home for each missing capability.** A missing capability makes exactly one page partial: the page whose subject it is. Every other page that mentions it does so in passing and links there. For example, client credentials are missing on the service identity page; the Spring HTTP client page mentions them without becoming partial. A page whose last missing capability is implemented returns to `implemented` in the same change.

**The status note.** A page that needs one opens with a `> [!STATUS]` callout. Each kind of limit has a fixed lead-in, so a reader (and the build) can tell them apart:

- `**Not implemented:**` capabilities of the page's subject that do not exist yet. **Only** on `partial` pages, and a `partial` page must have it.
- `**Not validated:**` environments the feature was not exercised in, such as an external cloud, a cluster, a managed service or another OS version. It does not make a page partial: the feature exists and is tested; the note says where it has not been run.
- `**Distribution:**` packages not published to public registries, no code-signing certificate, no official release key. It does not make a page partial: it concerns how PSO is delivered, not what it does.
- `**By design:**` a capability deliberately left out, with the reason or a link to its decision page (`packages/cli/docs/decisions/`). It does not make a page partial.

What never makes a page partial: a limit of another feature, an environment not exercised, a distribution limit, a design decision, an "Expected" transcript that was not captured (mark it with `evidence="expected"` instead).

Missing capabilities are also listed in `packages/cli/src/unimplemented.ts`, which the AI contexts repeat to assistants. Keep the two in step: a capability on that list has its home page marked partial, and a capability implemented since leaves both. `packages/cli/test/docs-status.test.ts` checks the status values and the status notes.

## Use screenshots with purpose

- Capture real PSO UI states. State the workspace state and whether processes were running. Do not make a stopped service look healthy.
- Put selectable commands, responses and JSON in text next to the image. A screenshot helps recognition; it is not the only source of instructions.
- Give every image descriptive alt text and a caption that points out one or two details the reader should notice.
- Keep screenshots under `packages/cli/portal/assets/screenshots/`. Refresh the curated set from the repository root with `npm run build` followed by `node support/scripts/capture-docs-screenshots.mjs` (Chrome or Edge required). Review the images before publishing because dynamic values and UI layout can change.
- Use `![description](@/assets/screenshots/name.png)` in portal Markdown. The site builder checks that the referenced asset exists.

## Review before publishing

Read the page as someone who has never seen PSO: can they tell which directory they are in, which command writes files, which file exposes the public route, why Spring checks the request again, and what they will see after running it? Check the command and API names against source, verify internal links, build the portal, and inspect desktop and mobile rendering when images or layout change.

## Where validation projects live

Examples that must run belong in `fixtures/<name>/` (see `support/fixtures/README.md`), not in the framework packages. When a page cites a fixture, link its README and name the command that runs it; never cite a path outside the repository.
