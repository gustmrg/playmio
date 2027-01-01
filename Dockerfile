FROM --platform=$BUILDPLATFORM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig*.json vite.config.ts index.html ./
COPY public ./public
COPY shared ./shared
COPY src ./src
RUN npx vite build

FROM node:24-slim AS runtime
WORKDIR /app

# ffmpeg and yt-dlp enable on-demand AAC/M4A transcoding and remote YouTube playback.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg yt-dlp && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PLAYMIO_HOST=0.0.0.0 \
    PLAYMIO_PORT=3847 \
    PLAYMIO_DATA_DIR=/data \
    PLAYMIO_MUSIC_DIRS=/music \
    PLAYMIO_SAVE_DIR=/data/downloads \
    PLAYMIO_STATIC_DIR=/app/dist

COPY package.json package-lock.json ./
# Skip unrelated native postinstall scripts under QEMU, then fetch only the
# prebuilt N-API binary required by webtorrent (TCP-only peers, no compiler).
RUN npm ci --omit=dev --ignore-scripts \
    && (cd node_modules/node-datachannel && ../../node_modules/.bin/prebuild-install -r napi) \
    && node -e 'import("webtorrent").then(() => process.exit(0))' \
    && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY shared ./shared
COPY electron ./electron
COPY server ./server

RUN mkdir -p /data /music && chown -R node:node /app /data /music
USER node

EXPOSE 3847

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e 'fetch("http://127.0.0.1:3847/health").then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))'

CMD ["node", "server/index.ts"]
