# The office image (build plan PR-18a, images/README.md): one image of the workspace, from which control, the executor,
# the console and the audit job each run one main. Build it from the repository's root at the commit it deploys:
#   docker build -f images/office.Dockerfile --build-arg REVISION=<40-hex commit> -t <repository>:<commit> .
# Behind a proxy, add --secret id=ca,src=<the proxy's CA bundle> and --build-arg HTTPS_PROXY=<proxy>. The CA is mounted
# only for the steps that download, over the system bundle, and HTTPS_PROXY is Docker's predefined build argument, which
# no step declares, so neither reaches the image or its history (images/images.ts inspect checks both).

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9 AS build
# Node is exactly CI's NODE_VERSION, because the code runs its .ts files directly. Azure Linux publishes no Node 22 image,
# so the tarball comes from nodejs.org, checked against the SHA-256 in nodejs.org's SHASUMS256.txt for v22.23.5 (read
# 20 December 2026).
ARG NODE_VERSION=22.23.5
ARG NODE_SHA256=cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8
# Each OS package is pinned to its exact version-release in Azure Linux's repository, which keeps the old ones (read
# 20 December 2026), and images/images.ts lint fails a package without one. Its dependencies come at the repository's
# versions of the day. The base image's ca-certificates-base holds 23 Microsoft and DigiCert roots, which verify Azure
# Linux's repository but not nodejs.org or github.com, so the build stage adds the full ca-certificates, whose install
# rewrites the system bundle. Behind a proxy the mounted CA covers that file: the rewrite fails with a p11-kit warning,
# tdnf still succeeds, and the mounted CA serves.
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y ca-certificates-3.0.0-20.azl3 tar-1.35-3.azl3 && \
    curl -fsSL --cacert /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" && \
    echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - && \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 && \
    rm /tmp/node.tar.xz
WORKDIR /src
COPY . .
# pnpm at package.json's packageManager version, whose hash corepack checks, and only the production dependencies.
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    NODE_EXTRA_CA_CERTS=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    corepack pnpm install --frozen-lockfile --prod
# Only the mains' import graph and the data they read (images/images.ts copy), never a test or a fake they do not import.
RUN node images/images.ts copy /out

FROM mcr.microsoft.com/azurelinux/base/core:3.0.20261207@sha256:3d80808f5246bec33b0ba1c13c11ae5639fb322520b4781a8ca8e061e3817cf9
# git, which control's brain publisher runs on the brain's bare repository (packages/control/brain/repo.ts).
RUN --mount=type=secret,id=ca,target=/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem \
    tdnf install -y git-2.45.4-4.azl3 && tdnf clean all
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /out /app
WORKDIR /app
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
USER 65532:65532
