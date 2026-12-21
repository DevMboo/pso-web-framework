# syntax=docker/dockerfile:1
# {{name}}: Rust service image (experimental runtime). Dependencies are built exactly as locked in Cargo.lock (--locked fails on a stale
# lock); the PSO development kit travels with the build context in .pso/vendor/cargo (pso docker:build copies it there).
FROM rust:1.100.1-slim-trixie AS build
WORKDIR /app
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY .pso/vendor/cargo .pso/vendor/cargo
COPY src src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/app/target \
    cargo build --release --locked --bin {{name}} && cp target/release/{{name}} /app/service

FROM debian:trixie-slim
# ca-certificates: the trust store for TLS to the identity provider and PostgreSQL; curl: the container health check
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build /app/service /app/service
COPY migrations migrations
COPY dispatch dispatch
ENV PSO_ENV=production
USER 10001
EXPOSE {{port}}
# the service applies its migrations (under a database lock, so replicas can start together), then serves
CMD ["/app/service"]
