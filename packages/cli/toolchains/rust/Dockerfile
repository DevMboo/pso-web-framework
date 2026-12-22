# Rust toolchain of PSO (experimental runtime): cargo, clippy, rustfmt and llvm-tools (pso test --coverage) at the version the service template pins in rust-toolchain.toml,
# for Rust services when Rust is not installed on the machine. CARGO_HOME is a directory any user may write (the CLI runs the container
# with the developer's uid on Linux); the registry cache is a named volume mounted there.
FROM rust:1.100.1-slim-trixie
RUN rustup component add clippy rustfmt llvm-tools \
 && mkdir -p /cargo && chmod 0777 /cargo
ENV CARGO_HOME=/cargo
WORKDIR /work
