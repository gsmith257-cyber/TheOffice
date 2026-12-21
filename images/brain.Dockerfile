# The brain worker's image (build plan PR-18a, images/README.md, D15): packages/brain's worker with its hash-pinned
# requirements and git, on an mcr Debian Python 3.13 base by digest. It holds no embedding model: the operator binds the
# embedding tier's model (O-15), and images/images.ts inspect fails an image that holds one. The app runs
# `python /app/server.py` with infra/brain/main.json's flags. Build it from the repository's root at the commit it
# deploys, with the proxy flags office.Dockerfile's header gives:
#   docker build -f images/brain.Dockerfile --build-arg REVISION=<40-hex commit> -t <repository>:<commit> .
# Its build context is packages/brain/ alone (brain.Dockerfile.dockerignore).

FROM mcr.microsoft.com/oryx/python:3.13-debian-bookworm-20261215.1@sha256:243eafe640393935b4073a2712878c907b15575c708a675aaaab4b24016982b5
# The base sets ORYX_AI_CONNECTION_STRING, an Application Insights key for oryx's own build tools. Empty, they send
# nothing; images/images.ts lint and inspect fail an oryx image that keeps it.
ENV ORYX_AI_CONNECTION_STRING=""
# git, which the worker runs on the brain's bare repository (packages/brain/brain.py), and every package it pulls in,
# each at the exact version bookworm or bookworm-security held on 20 December 2026 (apt-get install -s over https). The
# base's Debian sources are plain http, which not every build can reach, so they switch to https first. apt downloads as
# its own user, _apt, so a CA mounted for the build must be readable by all.
RUN --mount=type=secret,id=ca,target=/etc/ssl/certs/ca-certificates.crt,mode=0444 \
    sed -i 's|http://deb.debian.org/|https://deb.debian.org/|' /etc/apt/sources.list.d/debian.sources && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
      git=1:2.39.5-0+deb12u3 git-man=1:2.39.5-0+deb12u3 liberror-perl=0.17029-2 libcurl3-gnutls=7.88.1-10+deb12u15 \
      perl=5.36.0-7+deb12u4 perl-modules-5.36=5.36.0-7+deb12u4 libperl5.36=5.36.0-7+deb12u4 \
      libgdbm6=1.23-3 libgdbm-compat4=1.23-3 && \
    rm -rf /var/lib/apt/lists/*
# Faiss, NumPy, ONNX Runtime, tokenizers and the rest of their closure from packages/brain/requirements.txt, each wheel
# checked against its SHA-256. The file pins every one of them and pip installs with --no-deps, so pip resolves nothing
# (tokenizers declares huggingface-hub, which the worker never imports). The ONNX Runtime wheel ships three sample
# models in onnxruntime/datasets/, which only that folder's __init__.py loads and the worker never imports; the same
# layer deletes them from the interpreter's site-packages, so inspect's MODEL rule stays as strict as it is (L111 (a)).
RUN --mount=type=secret,id=ca,target=/etc/ssl/certs/ca-certificates.crt \
    --mount=type=bind,source=packages/brain/requirements.txt,target=/tmp/requirements.txt \
    pip install --no-cache-dir --root-user-action=ignore --cert /etc/ssl/certs/ca-certificates.crt \
      --require-hashes --no-deps -r /tmp/requirements.txt && \
    rm "$(python -c 'import sysconfig; print(sysconfig.get_path("purelib"))')"/onnxruntime/datasets/*.onnx
# The worker's import graph from server.py, and nothing else of packages/brain: images/images.ts list --kind brain fails
# when this list and the graph differ.
COPY packages/brain/auth.py packages/brain/brain.py packages/brain/model.py packages/brain/server.py /app/
WORKDIR /app
ARG REVISION
LABEL org.opencontainers.image.revision=$REVISION
USER 65532:65532
