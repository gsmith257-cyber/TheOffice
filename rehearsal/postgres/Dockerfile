# The rehearsal's Postgres: the pinned image of .github/workflows/ci.yml with libfaketime 0.9.10 built from source
# without its sleep wrappers (rehearsal/README.md says why the packaged library breaks lock_timeout and
# statement_timeout) and with signal-safe.patch, without which a timeout can crash a backend, and WAL archived for the
# restore drill.
FROM postgres:16.15@sha256:f9a7b9ebf6f56201f949db745e47bc423c0f0f8294bafe991cc10bf74b029657 AS build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential ca-certificates curl && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# Debian's orig tarball, the same bytes as Ubuntu's (sha256 from its .dsc, checked 17 December 2026).
# The built library's sha256 is pinned. A build of 22 December 2026 without the patch gave the bytes that CI's runs
# 50469573928 and 50607299977 gave, so CI builds these too.
COPY signal-safe.patch alarm.c /src/
RUN curl -fsSLo faketime.tar.gz https://deb.debian.org/debian/pool/main/f/faketime/faketime_0.9.10.orig.tar.gz \
	&& echo "729ad33b9c750a50d9c68e97b90499680a74afd1568d859c574c0fe56fe7947f  faketime.tar.gz" | sha256sum -c - \
	&& tar -xzf faketime.tar.gz \
	&& patch -d "$(ls -d /src/*/)" -p1 < signal-safe.patch \
	&& make -C "$(ls -d /src/*/src)" FAKETIME_COMPILE_CFLAGS=-UFAKE_SLEEP \
	&& cp "$(ls -d /src/*/src)/libfaketime.so.1" /src/libfaketime.so.1 \
	&& echo "97fd648e45ae504fcb3a8910ecef11d123d72fa711cb4a1fda5c3ec450434124  /src/libfaketime.so.1" | sha256sum -c -
# The library's own test: it dies within a second on the library without the patch.
RUN echo "+86400s" > offset && gcc -O1 -o alarm alarm.c \
	&& FAKETIME_TIMESTAMP_FILE=/src/offset FAKETIME_NO_CACHE=1 DONT_FAKE_MONOTONIC=1 LD_PRELOAD=/src/libfaketime.so.1 ./alarm 3

FROM postgres:16.15@sha256:f9a7b9ebf6f56201f949db745e47bc423c0f0f8294bafe991cc10bf74b029657
COPY --from=build /src/libfaketime.so.1 /usr/local/lib/faketime/libfaketime.so.1
# Every cluster initdb makes in this image archives its WAL. The driver passes the same settings on the command line.
RUN mkdir -p /var/lib/postgresql/archive && chown postgres:postgres /var/lib/postgresql/archive \
	&& printf "%s\n" "wal_level = replica" "archive_mode = on" "archive_command = 'test ! -f /var/lib/postgresql/archive/%f && cp %p /var/lib/postgresql/archive/%f'" \
		>> /usr/share/postgresql/postgresql.conf.sample
