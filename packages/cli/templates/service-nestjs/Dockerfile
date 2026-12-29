# syntax=docker/dockerfile:1
# {{name}}: NestJS service image (experimental runtime). `npm ci` installs exactly what package-lock.json names; the PSO packages travel
# with the build context in vendor/pso (pso docker:build keeps them current).
FROM node:24.18.0-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor vendor
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY src src
RUN npm run build && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.18.0-trixie-slim
# ca-certificates: the trust store for TLS to the identity provider and PostgreSQL; curl: the container health check
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json ./
COPY migrations migrations
ENV PSO_ENV=production NODE_ENV=production
USER 10001
EXPOSE {{port}}
# the service applies its migrations (under a database lock, so replicas can start together), then serves
CMD ["node", "dist/main.js"]
