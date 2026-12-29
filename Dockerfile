# Production image: the API, the MCP endpoint and the web app in one container.
# Build:  docker build -t selective-memory-brain .
# Run:    docker run -p 3000:3000 --env-file .env selective-memory-brain

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:22-slim AS run
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    TRANSFORMERS_CACHE=/app/.cache/models
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
# The privacy policy, terms and accessibility statement are served from these files.
COPY --from=build /app/docs ./docs
# Bake the local embedding model into the image so the server starts offline.
# --build-arg WARM_MODEL=0 leaves it out; the server then downloads it when first used.
ARG WARM_MODEL=1
RUN if [ "$WARM_MODEL" = "1" ]; then node dist/server/warmup.js; fi
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# The server as one file (vite.server.config.ts): it starts sooner than the many in dist/server.
CMD ["node", "dist/start/server.js"]
