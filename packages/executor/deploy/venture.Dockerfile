# The image of every venture's app (docs/spec/18-venture-infrastructure.md#images, lead decision L141). The executor
# packs this file beside the archive of the commit it builds, so no repository can change it, and Azure Container
# Registry builds it (packages/executor/deploy/image.ts). Registry builds run docker's classic builder, so the file uses
# nothing of BuildKit's: no mount, here-document or COPY --chmod.
#
# What a venture's repository holds: package.json with its pnpm lockfile, whose `main` is the server's file, and a
# `build` script when that file is made by one. The server listens on $PORT, runs as user 65532, and gets SIGTERM 30
# seconds before its container ends. The CI template's office:test job checks the same.

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9 AS build
# Node at images/office.Dockerfile's version, checked against nodejs.org's SHASUMS256.txt for it (read 20 December
# 2026), and the two packages its download needs, each at its exact version-release.
ARG NODE_VERSION=22.23.5
ARG NODE_SHA256=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
RUN tdnf install -y ca-certificates-3.0.0-20.azl3 tar-1.35-3.azl3 && \
    curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" && \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - && \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && \
    rm /tmp/node.tar.xz
WORKDIR /app
# The archive's one folder, which holds the repository.
ARG SOURCE
COPY ${SOURCE}/ ./
# CI=true answers pnpm's questions, since a build has no terminal. pnpm is package.json's packageManager, whose hash
# corepack checks, else corepack's own default.
ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack pnpm install --frozen-lockfile && \
    corepack pnpm run --if-present build && \
    corepack pnpm prune --prod

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app /app
WORKDIR /app
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
# The commit it was built from.
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
USER 65532:65532
# package.json's main, as the container's first process, so the app itself gets the stop signal.
CMD ["node", "."]
