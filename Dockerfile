FROM node:24-bookworm-slim

# Ensure HTTPS certificates exist for Baileys WSS & Cloudflare Atomic Time fallback
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src

# npm ci automatically runs postinstall (patch-sdk.mjs) and prepare (npm run build)
RUN npm ci && npm prune --omit=dev --ignore-scripts

ENV NODE_ENV=production
ENV TZ=Asia/Jakarta
ENV WA_CLOUD_MODE=1
ENV WA_DATA_DIR=/data
ENV HOST=0.0.0.0
ENV PORT=8765

RUN mkdir -p /data/auth /data/workspaces

EXPOSE 8765

HEALTHCHECK --interval=30s --timeout=6s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8765)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/http.js", "--always-on", "--cloud"]
