# The runner's image (build plan PR-18a, images/README.md, L93), which the sandbox host's app runs too, with its own
# command (packages/runner/sandbox/host.ts, L139): the office image's layout with both mains' import graph and roles/, Claude Code and Codex at the exact versions images/runner/package-lock.json locks, roles/third-party.json's
# pins under /opt/third-party, and the sandbox hooks' managed settings. Build it from the repository's root at the commit
# it deploys, with the proxy flags the office image's header gives:
#   docker build -f images/runner.Dockerfile --build-arg REVISION=<40-hex commit> -t <repository>:<commit> .
# The plan accounts' folders are a volume mounted under /var/lib/runner/accounts at run time: the image holds none
# (images/images.ts inspect checks it). Nothing here runs either CLI.

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9 AS build
# The same steps as office.Dockerfile's build stage, so the two builds share them.
ARG NODE_VERSION=22.23.5
ARG NODE_SHA256=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y ca-certificates-3.0.0-20.azl3 tar-1.35-3.azl3 && \
    curl -fsSL --cacert /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" && \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - && \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && \
    rm /tmp/node.tar.xz
WORKDIR /src
COPY . .
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    corepack pnpm install --frozen-lockfile --prod
# The runner main's and the sandbox hook's import graph, with the data READS names, roles/ among it.
RUN node images/images.ts copy /out --kind runner
# Each pin of roles/third-party.json at its commit, fetched with git and checked, into the folder RUNNER_SETUP's
# thirdPartyRoot names (packages/runner/third-party.ts).
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y git-2.45.4-4.azl3 && \
    GIT_SSL_CAINFO=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem node packages/runner/third-party.ts --install /opt/third-party
# The CLIs from the committed lockfile. Claude Code's postinstall (install.cjs) only links its platform package's binary
# over bin/claude.exe, and Codex has no install script: npm runs neither CLI.
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    cd images/runner && NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem npm ci --no-audit --no-fund && \
    mv node_modules /opt/clis
# impeccable's engine for the sandbox, whose IMPECCABLE_BIN names it (packages/runner/sandbox/sandbox.ts), so nothing
# downloads it at run time. Its digest is the one the pinned skill's own list gives.
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    set -- $(grep ' impeccable-linux-x64 ' /opt/third-party/impeccable/*/.claude/skills/impeccable/scripts/engine-checksums.txt) && [ "$#" = 3 ] && \
    mkdir -p /opt/impeccable/bin && \
    curl -fsSL --cacert /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem -o /opt/impeccable/bin/impeccable "https://github.com/pbakaus/impeccable/releases/download/engine-v$1/$2" && \
    echo "$3  /opt/impeccable/bin/impeccable" | sha256sum -c - && \
    chmod 755 /opt/impeccable/bin/impeccable
# npm and corepack's pnpm and yarn, with which a sandboxed session installs and tests a venture's code.
RUN corepack enable
# The managed settings that install the sandbox hooks, at Claude Code's managed-settings path on Linux (the runner
# README's Live step 6).
RUN mkdir -p /etc/claude-code && node packages/runner/sandbox.ts 'node /app/packages/control/tools/hook.ts' > /etc/claude-code/managed-settings.json

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y git-2.45.4-4.azl3 tar-1.35-3.azl3 gawk-5.2.2-2.azl3 diffutils-3.10-1.azl3 which-2.21-8.azl3 hostname-3.23-8.azl3 && tdnf clean all
COPY --from=build /usr/local/bin /usr/local/bin
COPY --from=build /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=build /out /app
COPY --from=build /opt /opt
COPY --from=build /etc/claude-code /etc/claude-code
WORKDIR /app
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
USER 65532:65532
