# The one-shot schema migration (docs/spec/06-deployment.md §6.3 "Migrations"). `db/` is a workspace of the root
# package, so the build stage installs from the root lockfile, which locks kysely and
# better-sqlite3 once for the migrations and the app, but only the `db` workspace's production
# dependencies. The runtime stage keeps the workspace's layout under /app, the root's hoisted
# node_modules beside db/ with any of db's own that npm nests under db/node_modules, so every
# module resolves as in a checkout.
# Build from the repository root: `docker build -f images/migrate/Dockerfile .`.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build

WORKDIR /app

# better-sqlite3 has no prebuilt binary for every image architecture and falls back to compiling
# its native addon; the toolchain only needs to exist for `npm ci`, not at runtime, so it stays
# out of the final image below.
RUN apt-get update && \
    apt-get install -y --no-install-recommends python3 make g++ && \
    rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY db/package.json db/
# `--workspace db` installs the db workspace's dependencies alone, none of the root's or the other
# workspaces', and `--omit=dev` leaves out its type packages and kysely-ctl, which only creates
# migrations in a checkout.
RUN npm ci --workspace db --omit=dev

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

# Links the published package to its repository (§6.3 "Images").
LABEL org.opencontainers.image.source=https://github.com/zamfono/pbx

WORKDIR /app/db

COPY --from=build /app /app
COPY db/migrate.ts ./
COPY db/migrations ./migrations
# migrate.ts's DB_FILE default, at the path it imports it from in a checkout too.
COPY packages/shared/src/stackPaths.ts /app/packages/shared/src/
# The `db` volume's mount point, owned by `node`: a fresh named volume takes it over, owner
# included, so this image can create the database whether or not api or core mounted it first.
RUN mkdir -p /data && chown node:node /data

ENV NODE_ENV=production
USER node

# The commit this image was built from (§6.3 "Images", §7 "Version"), passed by
# docker-bake.hcl's REVISION variable. Declared this late so a value that changes on every build
# — every commit gets its own — never busts the cache of any layer above it.
ARG ZAMFONO_REVISION
LABEL org.opencontainers.image.revision=$ZAMFONO_REVISION

# Retries only a briefly locked database file; a migration that fails on its own merits exits 1
# at once (§6.3 "Migrations", `migrate.ts`).
CMD ["node", "migrate.ts"]
