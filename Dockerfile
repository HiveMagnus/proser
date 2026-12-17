FROM node:24.24.0-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
# The official image names its Node release in NODE_VERSION. Record it so the
# runtime stage checks its copy of this binary against the tag above.
RUN test "$(node --version)" = "v$NODE_VERSION" && printf 'v%s\n' "$NODE_VERSION" > /opt/node-version
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl g++ make openssl python3 && rm -rf /var/lib/apt/lists/*
RUN npm install --global corepack@0.36.0 && corepack enable
WORKDIR /opt/proser

COPY ProserFactory/package*.json ProserFactory/prisma.config.ts ./factory/
COPY ProserFactory/prisma ./factory/prisma
COPY ProserFactory/vendor/deepmerge ./factory/vendor/deepmerge
RUN cd factory && PUPPETEER_SKIP_DOWNLOAD=1 npm ci && npm run db:generate
COPY ProserFactory/src ./factory/src
COPY ProserFactory/tsconfig*.json ./factory/
COPY ProserFactory/scripts/build.mjs ProserFactory/scripts/check-word-codec.cjs ./factory/scripts/
COPY ProserFactory/config ./factory/config
COPY ProserFactory/evaluation ./factory/evaluation
COPY ProserFactory/vendor/unicode ./factory/vendor/unicode
RUN cd factory && npm run build && npm prune --omit=dev

COPY ProserAuthor/package.json ProserAuthor/pnpm-lock.yaml ProserAuthor/pnpm-workspace.yaml ProserAuthor/turbo.json ProserAuthor/tsconfig.json ./author/
COPY ProserAuthor/apps/web ./author/apps/web
COPY ProserAuthor/packages ./author/packages
RUN cd author && corepack pnpm install --frozen-lockfile && corepack pnpm build \
    && find . -type d -name .turbo -prune -exec rm -r {} + \
    && node apps/web/scripts/container-runtime.mjs --prepare

FROM cgr.dev/chainguard/wolfi-base@sha256:bfabb3bc945076de490603cd5bd0592c5cc1ae32b5f98450816754a08bd0ab3b AS wolfi

FROM wolfi AS browser
# Chrome for Testing publishes the stable headless shell for both architectures.
RUN apk add --no-cache ca-certificates curl unzip \
    && version=158.0.8127.107 \
    && case "$(apk --print-arch)" in \
        x86_64) platform=linux64; digest=a471489f6d63a8bf235009d2a74f4465e9adff3c79eb8620602775a284b999af ;; \
        aarch64) platform=linux-arm64; digest=efa5fb5763113b9ef27ca815ec53550e20626c033681a59a7f00bbbde7a59bcd ;; \
        *) exit 1 ;; \
    esac \
    && archive="chrome-headless-shell-$platform" \
    && curl --fail --silent --show-error --location --retry 3 \
        "https://storage.googleapis.com/chrome-for-testing-public/$version/$platform/$archive.zip" -o /tmp/chrome.zip \
    && printf '%s  /tmp/chrome.zip\n' "$digest" | sha256sum -c - \
    && unzip -q /tmp/chrome.zip -d /tmp \
    && mv "/tmp/$archive" /chrome

FROM wolfi AS runtime
# Retain Wolfi's signed package inventory for vulnerability scans. The official
# Node binary keeps the build and runtime on the same Node and native-addon ABI.
# Use the maintained libxml2 package for the browser's transitive dependency.
RUN apk upgrade --no-cache \
    && apk add --no-cache ca-certificates curl \
        openssl libssl3 libcrypto3 'openssl-4.0-libssl>=4.0.4-r0' 'openssl-4.0-libcrypto>=4.0.4-r0' \
        libstdc++ libatomic gnutar gzip bzip2 'libxml2-16>=2.15.4-r6' \
        fontconfig font-opensans so:libglib-2.0.so.0 so:libnspr4.so so:libnss3.so \
        so:libatk-1.0.so.0 so:libatk-bridge-2.0.so.0 so:libdbus-1.so.3 so:libexpat.so.1 \
        so:libX11.so.6 so:libXcomposite.so.1 so:libXdamage.so.1 so:libXext.so.6 \
        so:libXfixes.so.3 so:libXrandr.so.2 so:libxcb.so.1 so:libxkbcommon.so.0 \
        so:libgbm.so.1 so:libudev.so.1 so:libasound.so.2 so:libatspi.so.0 \
    && addgroup -g 1000 node \
    && adduser -D -u 1000 -G node node
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /usr/local/LICENSE /usr/share/licenses/node/LICENSE
COPY --from=browser /chrome /opt/proser/chrome
# The copied binary must run on Wolfi and report the build image's Node release.
RUN --mount=type=bind,from=build,source=/opt/node-version,target=/tmp/node-version \
    test "$(node --version)" = "$(cat /tmp/node-version)"
WORKDIR /opt/proser
COPY LICENSE NOTICE ./
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PROSER_AUTHOR_CONTAINER=true \
    PROSER_CHROMIUM_EXECUTABLE_PATH=/opt/proser/chrome/chrome-headless-shell \
    PUBLICATION_FONT_MANIFEST=/opt/proser/fonts/manifest.json
COPY --from=build /opt/proser/factory /opt/proser/factory
COPY ProserFactory/scripts/install-publication-fonts.mjs ./factory/scripts/
COPY ProserFactory/deploy/document-authority/enforcement.sql ./factory/deploy/document-authority/
COPY scripts/initialize-compose-database.mjs scripts/init-compose-env.mjs scripts/hash-local-password.mjs ./factory/scripts/
RUN node factory/scripts/install-publication-fonts.mjs /opt/proser/fonts \
    && install -d -o node -g node -m 0700 factory/data factory/public/images
COPY --from=build /opt/proser/author /opt/proser/author
RUN install -d -o node -g node -m 0700 /opt/proser/author/apps/web/.next/cache
RUN cd /opt/proser/author/apps/web/.next \
    && chown node:node . server prerender-manifest.json server/preview-props.json \
        server/server-reference-manifest.json server/server-reference-manifest.js
ARG PROSER_REVISION
# Release builds pass the tag version; source builds report the package version.
ARG PROSER_VERSION=
LABEL org.opencontainers.image.revision=$PROSER_REVISION
RUN test "${#PROSER_REVISION}" -eq 40 && printf '%s\n' "$PROSER_REVISION" | grep -Eq '^[a-f0-9]{40}$' \
    && printf '%s\n' "$PROSER_REVISION" > /opt/proser/factory/REVISION \
    && if [ -n "$PROSER_VERSION" ]; then \
        printf '%s\n' "$PROSER_VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' \
        && printf '%s\n' "$PROSER_VERSION" > /opt/proser/factory/VERSION; \
    fi
USER 1000:1000
RUN "$PROSER_CHROMIUM_EXECUTABLE_PATH" --version
ENTRYPOINT []
WORKDIR /opt/proser/factory
CMD ["node", "dist/index.js"]
