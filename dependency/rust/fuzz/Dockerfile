# libFuzzer for the Rust SDK: the pinned stable image of the toolchain, a pinned nightly (libFuzzer needs -Z sanitizer flags) and
# cargo-fuzz. g++ builds libFuzzer itself. Used by support/scripts/rust-fuzz.mjs; the image never ships anywhere.
FROM rust:1.100.1-slim-trixie
RUN apt-get update && apt-get install -y --no-install-recommends g++ && rm -rf /var/lib/apt/lists/*
ARG NIGHTLY=nightly-2026-12-15
RUN rustup toolchain install "$NIGHTLY" --profile minimal \
 && cargo +"$NIGHTLY" install cargo-fuzz --version =0.13.2 --locked \
 && rustup default "$NIGHTLY"
# dependency/rust/rust-toolchain.toml pins the stable release for the workspace and outranks rustup's default: the environment
# variable outranks the file, so every cargo and rustc in this image is the nightly
ENV RUSTUP_TOOLCHAIN=$NIGHTLY
WORKDIR /work/fuzz
