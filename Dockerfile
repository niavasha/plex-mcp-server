# syntax=docker/dockerfile:1

# ── Build stage ───────────────────────────────────────────────────────────────
# Needs devDependencies (typescript) to compile, so this cannot be the runtime
# image. build/ is gitignored, so it is produced here rather than copied in.
FROM node:26-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

# ── Runtime stage ─────────────────────────────────────────────────────────────
FROM node:26-slim AS runtime

ENV NODE_ENV=production

# The server listens on 127.0.0.1 unless told otherwise. Inside a container that
# address is the container's own loopback, which a published port cannot reach,
# so the image listens on every container interface. Who can reach it is then
# decided by how the port is published: use `-p 127.0.0.1:3000:3000`.
# Change it with `-e MCP_HOST=<address>` (`::` adds IPv6). `--host` also wins
# over this value, but arguments after the image name replace CMD, so it has to
# be given as `--transport http --host <address>`.
ENV MCP_HOST=0.0.0.0

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=build /app/build ./build

# Renewed Trakt tokens are saved here. Mount a host FOLDER at /data, owned by
# UID 1000 with mode 700, to keep the Trakt sign-in across container restarts; a
# single-file bind mount does not work, because the file is replaced by a rename.
# DL3064 flags "TOKEN" in the name; the value is only a file path, not a secret.
# hadolint ignore=DL3064
ENV TRAKT_TOKEN_FILE=/data/trakt.env
RUN mkdir -p /data && chown 1000:1000 /data && chmod 700 /data

# Drop privileges — the node image ships an unprivileged `node` user (UID 1000).
USER 1000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.MCP_PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["node", "build/plex-mcp-server.js"]
CMD ["--transport", "http"]
