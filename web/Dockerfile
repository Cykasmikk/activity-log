# Activity Log, web container flavour. Build from the repo root.
#
# Enterprise (Harbor proxy-cache / mirror, Artifactory Debian mirror; no Docker Hub or deb.debian.org egress):
#   docker build -f web/Dockerfile -t activity-log-web \
#     --build-arg HARBOR_REGISTRY=harbor.corp.internal \
#     --build-arg APT_MIRROR=https://artifactory.corp.internal/artifactory/debian-remote \
#     --build-arg APT_SECURITY_MIRROR=https://artifactory.corp.internal/artifactory/debian-security-remote .
# This machine (Docker Hub):
#   docker build -f web/Dockerfile -t activity-log-web --build-arg HARBOR_REGISTRY=docker.io .
#   docker run -d --name activity-log -p 127.0.0.1:3050:3050 -v activity-log-data:/data activity-log-web
# then open http://localhost:3050 (see web/README.md for other machines and sign-in). web/compose.yaml does this for you.
#
# Runs as numeric non-root USER 1001:0 and works under OpenShift restricted-v2 (any random UID, GID 0) and
# VKS/PSA "restricted" with readOnlyRootFilesystem: true, as long as /data and /tmp are writable mounts.
#
# Internal CA (TLS to PingIdentity, LiteLLM, Artifactory):
#   - at run time (preferred): mount the bundle and set NODE_EXTRA_CA_CERTS=/path/to/ca.pem (deploy/k8s does this);
#     tools that read OpenSSL defaults also honour SSL_CERT_FILE.
#   - at build time: --build-arg CORP_CA_PEM_B64="$(base64 -w0 corp-ca.pem)" adds it to the system store at
#     /usr/local/share/ca-certificates/corp-ca.crt (for apt), then set NODE_EXTRA_CA_CERTS to that path at run time.
#   With an https APT_MIRROR signed by the internal CA, pass CORP_CA_PEM_B64 too (apt packages are GPG-verified either way).
ARG HARBOR_REGISTRY=harbor.corp.internal
ARG NODE_IMAGE=library/node:22.23.5-bookworm-slim
FROM ${HARBOR_REGISTRY}/${NODE_IMAGE}

ARG APT_MIRROR=""
ARG APT_SECURITY_MIRROR=""
ARG CORP_CA_PEM_B64=""
ARG VERSION="dev"
ARG REVISION="unknown"
ARG CREATED=""
LABEL org.opencontainers.image.title="activity-log-web" \
      org.opencontainers.image.description="Activity Log web container: shared viewer + API on SQLite" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"

# Optional internal CA and Artifactory Debian mirrors, then OCR (tesseract) only.
RUN set -eu; \
    if [ -n "${CORP_CA_PEM_B64}" ]; then \
      mkdir -p /usr/local/share/ca-certificates; \
      echo "${CORP_CA_PEM_B64}" | base64 -d > /usr/local/share/ca-certificates/corp-ca.crt; \
      if command -v update-ca-certificates >/dev/null 2>&1; then update-ca-certificates; \
      else cat /usr/local/share/ca-certificates/corp-ca.crt >> /etc/ssl/certs/ca-certificates.crt 2>/dev/null || true; fi; \
    fi; \
    src=/etc/apt/sources.list.d/debian.sources; \
    if [ -n "${APT_SECURITY_MIRROR}" ]; then sed -i "s#^URIs: http://deb.debian.org/debian-security\$#URIs: ${APT_SECURITY_MIRROR}#" "$src"; fi; \
    if [ -n "${APT_MIRROR}" ]; then sed -i "s#^URIs: http://deb.debian.org/debian\$#URIs: ${APT_MIRROR}#" "$src"; fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

WORKDIR /app
# only what this flavour runs: the shared UI, the shared API and the web server
COPY --chown=1001:0 actions.mjs session-format.mjs features.mjs event-api.mjs ai-client.mjs ai-service.mjs ask-agent.mjs engage.mjs redact.mjs crop.mjs ./
COPY --chown=1001:0 vendor/jpeg-js/ vendor/jpeg-js/
COPY --chown=1001:0 viewer/index.html viewer/app.js viewer/network.js viewer/patina-tokens.css viewer/patina-fonts.css viewer/style.css viewer/manifest.webmanifest viewer/pwa-sw.js viewer/
COPY --chown=1001:0 viewer/fonts/ viewer/fonts/
COPY --chown=1001:0 viewer/icons/icon-192.png viewer/icons/icon-512.png viewer/icons/maskable-512.png viewer/icons/icon.svg viewer/icons/
COPY --chown=1001:0 web/server.mjs web/sqlite-db.mjs web/s3-store.mjs web/vb-crypto.mjs web/retention.mjs web/trajectory.mjs web/vision.mjs web/logger.mjs web/config.mjs web/auth.mjs web/signin.mjs web/live.mjs web/training-admin.mjs web/

# OpenShift assigns a random UID in group 0: give group 0 the owner's rights (g=u). The code is then made
# read-only for everyone, so the app can't modify itself even without readOnlyRootFilesystem; /data stays writable.
RUN mkdir -p /app /data \
 && chown -R 1001:0 /app /data \
 && chgrp -R 0 /app /data \
 && chmod -R g=u /app /data \
 && chmod -R a-w /app

USER 1001:0
ENV AL_DATA=/data AL_PORT=3050 AL_HOST=0.0.0.0 NODE_ENV=production NODE_NO_WARNINGS=1 HOME=/tmp
VOLUME /data
# 3050 by default (web/compose.yaml); Kubernetes overlays set AL_PORT=8080.
EXPOSE 3050
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://127.0.0.1:'+(process.env.AL_PORT||3050)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "web/server.mjs"]
