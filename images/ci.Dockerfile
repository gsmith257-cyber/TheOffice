# The image a venture's CI jobs run in (docs/spec/18-venture-infrastructure.md#runners, lead decision L142): GitLab
# Runner, git, Node with npm and corepack, the license check the CI template runs, and impeccable's detector at
# roles/third-party.json's pin. Each venture's runner job (infra/gitlab/main.json) starts it with its own args, runs one
# CI job in it with the shell executor, and exits. It holds nothing else of this repository and no secret. Build it from
# the repository's root, with the proxy flags the office image's header gives:
#   docker build -f images/ci.Dockerfile --build-arg REVISION=<40-hex commit> -t <repository>:<commit> .

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9 AS build
# The same steps as office.Dockerfile's build stage, so the builds share them.
ARG NODE_VERSION=22.23.5
ARG NODE_SHA256=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y ca-certificates-3.0.0-20.azl3 tar-1.35-3.azl3 && \
    curl -fsSL --cacert /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" && \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - && \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && \
    rm /tmp/node.tar.xz
# GitLab Runner, checked against the release's own release.sha256 (read 22 December 2026). GitLab asks for the runner's
# major and minor version to follow the server's, so the pin moves with infra/gitlab's gitlabVersion.
ARG GITLAB_RUNNER_VERSION=19.7.0
ARG GITLAB_RUNNER_SHA256=b6136a264e6576c6ac9df727d1922d39988e85e6163f39009d8bc529d64e8aa1
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    curl -fsSL --cacert /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem -o /usr/local/bin/gitlab-runner "https://gitlab-runner-downloads.s3.dualstack.us-east-1.amazonaws.com/v${GITLAB_RUNNER_VERSION}/binaries/gitlab-runner-linux-amd64" && \
    echo "${GITLAB_RUNNER_SHA256}  /usr/local/bin/gitlab-runner" | sha256sum -c - && \
    chmod 755 /usr/local/bin/gitlab-runner
WORKDIR /src
COPY . .
# The license check and what it imports, at the path the CI template runs.
RUN node images/images.ts copy /opt/office --kind ci
# impeccable's skill at its pinned commit, and the engine its own checksum list names, at the paths the CI template uses.
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y git-2.45.4-4.azl3 && \
    GIT_SSL_CAINFO=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem node packages/runner/third-party.ts --install /tmp/third-party && \
    mkdir -p /opt/skills /opt/impeccable/bin && \
    cp -r /tmp/third-party/impeccable/*/.claude/skills/impeccable /opt/skills/impeccable && \
    set -- $(grep ' impeccable-linux-x64 ' /opt/skills/impeccable/scripts/engine-checksums.txt) && [ "$#" = 3 ] && \
    curl -fsSL --cacert /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem -o /opt/impeccable/bin/impeccable "https://github.com/pbakaus/impeccable/releases/download/engine-v$1/$2" && \
    echo "$3  /opt/impeccable/bin/impeccable" | sha256sum -c - && \
    chmod 755 /opt/impeccable/bin/impeccable
# corepack's pnpm and yarn. Each runs the version a venture's package.json names, checked against that name's hash.
RUN corepack enable
# The folders a CI job writes: its clone, its cache, and a home for corepack's and pnpm's own files.
RUN mkdir -p /ci/builds /ci/cache /ci/home

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9
# git, for the runner's clone and the template's diff, with hostname and awk, which the runner's own job script calls. git
# trusts GitLab by the certificate the job mounts. Node, with which corepack and pnpm download, has its own roots.
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y git-2.45.4-4.azl3 hostname-3.23-8.azl3 gawk-5.2.2-2.azl3 && tdnf clean all
COPY --from=build /usr/local/bin /usr/local/bin
COPY --from=build /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=build /opt /opt
COPY --from=build --chown=65532:65532 /ci/builds /builds
COPY --from=build --chown=65532:65532 /ci/cache /cache
COPY --from=build --chown=65532:65532 /ci/home /home/ci
ENV HOME=/home/ci COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /home/ci
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
USER 65532:65532
ENTRYPOINT ["gitlab-runner"]
