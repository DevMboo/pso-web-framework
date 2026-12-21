# Fuzzing regressions

One folder per target (`http_head`, `chunked`, `json`, `base64`, `jwt`, `jwks`, `config`). Each `.bin` file is an input that once
broke a property of that target. `cargo test -p pso-fuzz` replays every file before the run, so a fixed problem stays fixed.

When `cargo test -p pso-fuzz` or the libFuzzer harness (`dependency/rust/fuzz`) reports a failure: fix the parser, then save the
shrunk input from the report (or libFuzzer's `crash-*` file) here as `<target>/<short-description>.bin`.
