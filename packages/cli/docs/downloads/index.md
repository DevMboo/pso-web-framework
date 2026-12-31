---
title: Downloads
description: Download PSO Web (0.3.2) for Windows x64 - the recommended portable ZIP and the experimental, Authenticode-unsigned installer - verify them, install, update and roll back.
order: 1
status: implemented
keywords: [downloads, PSO Web 0.3.2, portable, installer, Windows x64, checksum, SHA-256, Ed25519, update, rollback]
related: [getting-started/installation, getting-started/requirements, operations/releases/release-integrity-and-signing, reference/migration]
---
> [!STATUS]
> **Distribution:** the Windows installer and the portable ZIP are **not Authenticode-signed**, and the installer flow has not been validated end to end on other Windows versions or under corporate application control. `SHA256SUMS` and the packages are signed with the project's Ed25519 release key (below).

**PSO Web — Cloud Ecosystem Framework**

**One ecosystem. Independent teams. Unified architecture.**

PSO Web Framework is free and open-source software, licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). It has no telemetry, license check or paid tier ([privacy policy](/downloads/privacy-policy)). The maintainer is [DevMboo](https://github.com/DevMboo). The source code is public at [github.com/DevMboo/pso-web-framework](https://github.com/DevMboo/pso-web-framework).

> [!NOTE]
> **The current release is PSO Web `0.3.2`** (GitHub prerelease of the source repository, because its Windows files are unsigned; `0.2.0-rc.4`
> was the first public release). It is the release this documentation describes: the official application structures, the reference Product CRUD, the
> infrastructure engine, the NestJS and PSO orchestrators, FEI/MEI with React, Angular and Vue, the Spring Boot, ASP.NET Core, Laravel, FastAPI, Django and Rust runtimes, and the cloud engine. Its Java libraries are `com.pso:*:0.3.2`
> and are included.

> [!WARNING]
> **The Windows installer and the portable ZIP are NOT Authenticode-signed.** This is a prerelease published by the maintainer
> without a code-signing certificate; it is not a SignPath-signed production release. Windows Smart App Control or SmartScreen may
> block the installer. Never disable those protections: use the portable ZIP, or wait for a signed release.

**Code signing.** PSO Web uses the [SignPath Foundation](https://signpath.org/) free code-signing program for open-source projects to
sign its Windows executables. The application is pending: until it is accepted, no release is signed through SignPath. What will be
signed, how each signing request is approved and who approves it are described in the [code signing policy](/downloads/code-signing-policy).

## Download PSO Web (0.3.2)

| Release detail | Value |
| --- | --- |
| Release | [`v0.3.2`](https://github.com/DevMboo/pso-web-framework/releases/tag/v0.3.2) (public prerelease of the source repository) |
| Platform | Windows 10/11 x64 |
| Recommended asset | `PSO-Web-0.3.2-win-x64-portable.zip` |
| Experimental asset | `PSO-Web-0.3.2-win-x64.exe`, **Authenticode-unsigned** |
| Also on the release page | the npm tarballs of the 17 `@pso/*` packages (0.3.2) and the `com.pso:*:0.3.2` Maven file repository, with their SBOMs |
| Node.js requirement | Bundled private runtime; no system Node.js installation |
| Java | JDK 21 or newer for Spring services; the matching `com.pso` Maven repository is included (`pso java:install`) |
| Access | public: no GitHub account needed |
| Security | No Authenticode signature; `SHA256SUMS` and the package are signed with the project's Ed25519 release key (below) |

:::download-button url="https://github.com/DevMboo/pso-web-framework/releases/download/v0.3.2/PSO-Web-0.3.2-win-x64-portable.zip" label="Download PSO Web — Windows x64 portable (0.3.2, recommended)"

The **portable ZIP is the recommended download**. It installs nothing: extract it and run `pso.cmd`
([Installation](/getting-started/installation)).

:::download-button url="https://github.com/DevMboo/pso-web-framework/releases/download/v0.3.2/PSO-Web-0.3.2-win-x64.exe" label="Download the experimental, Authenticode-unsigned Windows x64 installer (0.3.2)"

The **installer is experimental and unsigned**: it carries the same content, but its real Windows installation flow (wizard, PATH
entry, uninstaller) has not been validated end to end, because Smart App Control on the validation machine refuses unsigned
installers. It may block it on your machine too. Read `INSTALL.md` on the release page first.

The [release page](https://github.com/DevMboo/pso-web-framework/releases/tag/v0.3.2) also holds `PORTABLE.md`, `INSTALL.md`, the checksums, the detached signature, the public key, the
release manifest, the SBOMs and the notices.

## Verify before use

Download `SHA256SUMS`, `SHA256SUMS.sig` and `release-signing-key.public.pem` from the same release, then compare:

```powershell
Get-FileHash .\PSO-Web-0.3.2-win-x64-portable.zip -Algorithm SHA256
Get-Content .\SHA256SUMS
```

The expected SHA-256 of every asset is in `SHA256SUMS` on the release page.

The Windows files are listed in `SHA256SUMS` and the package archives in `SHA256SUMS-PACKAGES`, both signed.

 `SHA256SUMS` is signed with Ed25519 by the
release key `7ebced006968027b3ca9939c1e245637ce93ba8bb6261a125a0fd31f957dcc89` (fingerprint of `release-signing-key.public.pem`,
also published in this repository's documentation). The signature proves integrity relative to that key; the key travels with the
release, so confirm the fingerprint here, through a channel other than the download, before relying on it. Stop if a checksum or the
signature differs.

## Code signing policy

No PSO Web release is Authenticode-signed yet, including 0.3.2. The [code signing policy](/downloads/code-signing-policy) describes how signed releases
will be built, approved and verified, and who is responsible for them; the [privacy policy](/downloads/privacy-policy) states what PSO Web
transfers over the network (nothing unless you ask for it).

## Install, update and roll back

- **New installation:** extract the ZIP into a writable folder (for example `C:\Tools\pso`), run `.\pso.cmd --version` and
  `.\pso.cmd doctor`, and optionally add its `bin` directory to your user PATH. Then `pso java:install` for Spring services. See
  [Installation](/getting-started/installation).
- **Update an existing portable installation** that trusts the same key: `pso update install --package <extracted-zip>\.pso-install\packages\0.3.2.psopkg`,
  then `pso integrity check --full` and `pso java:install`. The previous version is kept side by side.
- **You already have a 0.3.2:** its files were replaced on 2026-12-29, with the same number, to include the NestJS orchestrator, and three more times that day: to correct `pso release:logs`, to correct `pso deploy:init` and Kubernetes updates, and to publish HTTPS services through a Kubernetes connection. They were replaced eight more times on 2026-12-30: to correct `pso release:logs` on Kubernetes, to show the last 200 lines of the pod in a failed rollout there, to publish services that require a client certificate, to read certificates of cert-manager, to include the [Fastify orchestrator](/orchestrator/fastify/overview), and to give the NestJS and Fastify orchestrators [Channels](/orchestrator/connections/channels), [Dispatch](/dispatch/overview) and [files](/orchestrator/requests/file-uploads), to limit how long an orchestrator [waits for the event broker](/dispatch/operate/reliability#when-the-broker-does-not-answer), and to let consumers go on [after Redis lost its data](/dispatch/operate/reliability#when-redis-loses-its-data). That last one also changed the Java libraries and the development kits of the other languages: see [migration](/reference/migration). They were replaced twice on 2026-12-31: so that an outage of Redis does not restart the orchestrators published [through a Kubernetes connection](/operations/servers/kubernetes), and to limit how long a Spring service [waits for the event broker](/dispatch/operate/reliability#when-the-broker-does-not-answer), which changed the Java libraries again. You have the current files if the SHA-256 of your ZIP is the one in `SHA256SUMS`. `pso update install` refuses a version that is already installed (`INSTALL_EXISTS`): extract the new ZIP into a new folder and use that one. In the files of 2026-12-26, `pso create orchestrator` creates the PSO orchestrator and does not know `--runtime pso`.
- **Roll back:** `pso update rollback` returns to the previous version; `pso update list` shows the installed versions and `pso update rollback --to <version>` selects one of them (checked against its recorded hashes first). Workspaces live outside the installation and are not touched
  by an update, a rollback or removal of the folder; migrate them separately ([migration](/reference/migration)).

Do not disable or bypass Smart App Control, SmartScreen, Defender or organizational policy. If your system blocks the files, ask
your administrator or wait for a signed release. See [Release integrity and signing](/operations/releases/release-integrity-and-signing).

## Troubleshooting a download

| Symptom | Cause | Fix |
| --- | --- | --- |
| the download button answers `404` | the asset name changed or the release is not reachable | open the [release page](https://github.com/DevMboo/pso-web-framework/releases/tag/v0.3.2) and download from there |
| the SHA-256 differs from `SHA256SUMS` | an incomplete or altered download | delete the file and download it again from the release page; never run a file whose hash differs |
| Windows blocks the installer ("An Application Control policy blocked this file") | Smart App Control or another policy refuses unsigned files | use the portable ZIP, or ask your administrator; do not switch the protection off |
| `pso update install` refuses the package | the installation trusts another signing key | that is the protection working: extract the ZIP into a new folder instead |

## Previous releases (historical)

The earlier public release candidates, `v0.3.0-rc.1` and `v0.2.0-rc.4` to `v0.2.0-rc.8`, stay on the [releases page](https://github.com/DevMboo/pso-web-framework/releases) for rollback.
Earlier releases (rc.1 to rc.3 of 0.2.0 and the 0.1 alphas) were private prereleases in the maintainer's release archive; they are kept
unchanged for rollback but are not public. They are not recommended for new work; the 0.1 alphas describe the 0.1 framework.

| Release | Asset | Status |
| --- | --- | --- |
| `v0.1.0-alpha.2` (private archive) | `PSO-Web-0.1.0-alpha.2-win-x64-portable.zip` (SHA-256 `094b4cd555fd837d46688d45f82b9805b8c8c73667c6f63dc172f4f9c4c45dbe`) | 0.1 portable developer preview |
| `v0.1.0-alpha.1` | 0.1 installer encrypted for one validation recipient | not a general installation path |
