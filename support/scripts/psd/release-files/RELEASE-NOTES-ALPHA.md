# PSO Web {{LABEL}} — unsigned developer build

**Unsigned build notice.** Nothing in this release is Authenticode-signed and Windows has not verified the publisher. Project: PSO Web Framework (maintainer: DevMboo, https://github.com/DevMboo), free and open-source software under the Apache License 2.0. The signing key shipped with the files provides integrity, not publisher authentication (fingerprint `{{FINGERPRINT}}`, informational only).

## Assets

| Asset | Status |
|---|---|
| `{{ZIP}}` (SHA-256 `{{ZIP_SHA256}}`) | **Recommended.** Portable, no installation, bundled private Node.js, `pso.cmd` launcher. Validated from the exact ZIP in an isolated folder with no Node.js on PATH. See `PORTABLE.md`. |
| `PSO-Web-{{LABEL}}-win-x64.exe` | **Experimental, not validated end to end.** Inno installer with the same content. Its real Windows installation flow (wizard, PATH entry, uninstaller) has **not** been executed, because the validation machine's Smart App Control refuses to start any unsigned installer. Windows Smart App Control may block it on your machine too. |
| `SHA256SUMS`, `SHA256SUMS.sig` | Checksums of the assets above and the documents beside them, signed with the key above (integrity only). |
| `pso-npm-*-packages.zip`, `pso-java-*-maven-repository.zip`, `SHA256SUMS-PACKAGES`, `SHA256SUMS-PACKAGES.sig` | When published with the release: the npm packages and the PSO Java Maven repository, with their own signed checksums. |

An existing portable installation updates in place with the package inside the ZIP (`pso update install --package <extracted-zip>\.pso-install\packages\{{LABEL}}.psopkg`); `pso update rollback --to <version>` returns to an installed earlier version.

## What is in this release

{{CHANGES}}

## Known limits

No Authenticode signature; Smart App Control, SmartScreen or enterprise policy may block the installer; no independent publisher authentication; package not encrypted; Windows x64 only; no independent security review.
