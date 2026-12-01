FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig*.json vite.config.ts index.html ./
COPY public ./public
COPY shared ./shared
COPY src ./src
RUN npx vite build

FROM node:24-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    PLAYMIO_HOST=0.0.0.0 \
    PLAYMIO_PORT=3847 \
    PLAYMIO_DATA_DIR=/data \
    PLAYMIO_MUSIC_DIRS=/music \
    PLAYMIO_STATIC_DIR=/app/dist

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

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
