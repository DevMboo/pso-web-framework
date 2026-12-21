# dependency/

Everything per runtime that accompanies the PSO distribution besides the TypeScript packages of `packages/`: the source of each
language's PSO SDK, next to the packages built from it, plus the bundled Node.js runtime and the launcher. `inventory.json` lists every
item with its location, where it is installed, its licence and the code that reads it.

```text
dependency/
  java/               the Spring Boot SDK: Maven multi-module build of the com.pso artifacts (pso-bom, starters, pso-test, mvnw)
  dotnet/             the ASP.NET Core SDK: src/ (Pso.AspNetCore, Pso.EntityFrameworkCore, Pso.Dispatch.*, Pso.Testing), tests/, Pso.slnx
    nuget/            built: the .nupkg of the development kit
  php/                the Laravel SDK: pso-laravel, pso-testing, toolchain/ (the PHP toolchain image used to build and test them)
    composer/         built: the Composer artifact repository of the development kit
  python/             the Python SDKs: pso-sdk, pso-fastapi, pso-django, pso-testing
    wheels/           built: the wheels of the development kit
  rust/               the Rust runtime (experimental): a Cargo workspace of the pso-* crates, in-house except tokio, ring, rustls
    cargo/            built: the shipped crates as source (a service compiles them as path dependencies)
  kit.json            the development kit manifest: version, the directory of each ecosystem, SHA-256 of every built package
  node/               the Node.js runtime bundled by the installer and the portable build (runtime.json describes it)
  tools/launcher/     pso.cmd, the version-directory launcher of an installation
  inventory.json      every item, including the third-party Node.js modules shipped from node_modules/
```

## Building and testing

| Runtime | Build and test | Packages it produces |
|---|---|---|
| Java | `cd dependency/java && ./mvnw -B install` | `com.pso:*` in `~/.m2`; `node support/scripts/release-maven.mjs` writes the release repository to `outputs/distribution/maven` |
| .NET | `dotnet test Pso.slnx` in `dependency/dotnet` (natively, or in `mcr.microsoft.com/dotnet/sdk:10.0.404-noble`) | `node support/scripts/build-sdks.mjs --only nuget` |
| PHP | `php vendor/bin/phpunit` in `dependency/php/pso-laravel` and `pso-testing` (the `pso-toolchain-php:8.4` image has every extension) | `node support/scripts/build-sdks.mjs --only composer` |
| Rust | `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings` and `cargo test --workspace` in `dependency/rust` (PostgreSQL tests need `PSO_TEST_PG_PASSWORD`; see `crates/pso-data/tests/postgres.rs`) | `node support/scripts/build-sdks.mjs --only cargo` |
| Python | `python -m pytest <package>/tests` with `PYTHONPATH` set to the packages' `src` folders (a local `dependency/python/.venv`, or the uv toolchain image) | `node support/scripts/build-sdks.mjs --only python` |

The sources, this README, the inventory and the descriptors are committed. Built packages (`nuget/`, `composer/`, `wheels/`,
`cargo/`, `kit.json`), build directories (`target/`, `bin/`, `obj/`, `vendor/`, `.venv/`) and the copied Node.js binaries are not.

## How it ships

- **npm package**: `npm pack` of `@pso/cli` runs `support/scripts/stage-cli-dependency.mjs` (prepack), which copies the built kit into
  `packages/cli/dependency/` after checking every file against `kit.json`, and removes that copy afterwards (postpack).
- **Installer and portable builds**: `dist.config.json` takes the built kit from `dependency/` into `node_modules/@pso/cli/dependency/`,
  with the same layout, and the launcher into `bin/`. The Node.js runtime becomes `<installation>/runtime/node.exe`. The SDK sources are
  never shipped; the Java artifacts reach an installation as a Maven repository (`pso java:install --from`).
- **The CLI** (`packages/cli/src/runtimes/sdk.ts`) looks for the kit in `PSO_SDK_DIR`, its own `dependency/`, the former packaged
  layout `sdk/<version>/` (installations made before this layout), and the framework checkout's `dependency/`. In a checkout,
  `pso java:install` builds `dependency/java/`.

Ordinary package-manager directories (`node_modules`, `~/.m2`, NuGet and uv caches) stay where their tools expect them.
