# syntax=docker/dockerfile:1.7
#
# nats-ceesafe, built with ceesafec (CeeSafe to C, then cc) and run on distroless as a non-root user. The binary
# needs only glibc: TLS comes from ceetls, fetched with git at build time, and nothing links OpenSSL. CeeSafeLibs comes in as the named build context `ceesafelibs`, placed where the manifests look for it
# (../../../CeeSafeLibs from each package):
#
#   docker buildx build --build-context ceesafelibs=https://github.com/CeeSafe/CeeSafeLibs.git#<commit> -t nats-ceesafe .
#
# .github/workflows/docker.yml builds it for linux/amd64 and linux/arm64 on a v* tag.

ARG CEESAFE_VERSION=v0.95.80

FROM debian:bookworm-slim AS build
ARG CEESAFE_VERSION
ARG TARGETARCH
RUN apt-get -o Acquire::Retries=5 update \
    && apt-get -o Acquire::Retries=5 install -y --no-install-recommends build-essential ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*
# The compiler, from its GitHub release, checked against the release's SHA256SUMS.
RUN set -eu; \
    case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "no ceesafec for $TARGETARCH" >&2; exit 1 ;; esac; \
    base="https://github.com/CeeSafe/CeeSafe/releases/download/$CEESAFE_VERSION"; \
    cd /tmp; \
    curl -fsSLO --retry 5 --retry-all-errors --retry-delay 10 "$base/ceesafec-linux-$arch.tar.gz"; \
    curl -fsSLO --retry 5 --retry-all-errors --retry-delay 10 "$base/SHA256SUMS"; \
    grep " ceesafec-linux-$arch.tar.gz\$" SHA256SUMS | sha256sum -c -; \
    tar -xzf "ceesafec-linux-$arch.tar.gz" -C /usr/local/bin ceesafec; \
    ceesafec --version
COPY --from=ceesafelibs . /src/CeeSafeLibs/
COPY . /src/apps/nats-ceesafe/
WORKDIR /src/apps/nats-ceesafe/server
RUN ceesafec build -o out/nats-ceesafe --cflag -O2 && out/nats-ceesafe --version
# JetStream's store directory, owned by distroless's nonroot user (65532), for a named volume to start from.
RUN mkdir -p /data/jetstream && chown -R 65532:65532 /data

FROM gcr.io/distroless/base-debian12:nonroot
COPY --from=build /src/apps/nats-ceesafe/server/out/nats-ceesafe /usr/local/bin/nats-ceesafe
COPY --from=build /src/apps/nats-ceesafe/LICENSE /src/apps/nats-ceesafe/NOTICE /usr/share/doc/nats-ceesafe/
COPY --from=build --chown=65532:65532 /data /data
VOLUME ["/data"]
# Clients 4222, monitoring 8222, routes 6222: nats-server's ports.
EXPOSE 4222 6222 8222
USER nonroot
ENTRYPOINT ["/usr/local/bin/nats-ceesafe"]
# JetStream on, with its file store in the volume, and monitoring. Give other flags, or `-c /etc/nats/nats.conf` with
# a mounted config file, to replace these.
CMD ["-js", "-sd", "/data/jetstream", "-m", "8222"]
