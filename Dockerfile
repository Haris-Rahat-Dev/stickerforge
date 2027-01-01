FROM node:22-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg webp curl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY server/tsconfig.json server/tsconfig.json
COPY web/tsconfig.json web/tsconfig.json
COPY vite.config.ts vite.config.ts
COPY server/src server/src
COPY web web

# Optional Firebase web client config (baked into web/dist at build time).
ARG VITE_FIREBASE_API_KEY=""
ARG VITE_FIREBASE_AUTH_DOMAIN=""
ARG VITE_FIREBASE_PROJECT_ID=""
ARG VITE_FIREBASE_APP_ID=""

RUN npm run build

ENV NODE_ENV=production
ENV PORT=3210
ENV HOST=0.0.0.0
EXPOSE 3210

VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3210/healthz || exit 1

CMD ["node", "server/dist/index.js"]
