# Deployment image (Cloud Run or any container host). For local use you do not
# need Docker: `npm install && npm start`, or MCP_HTTP=stdio for desktop clients.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
# Optional dependencies are installed on purpose: they carry the SQLite backend,
# the local embedding model runtime, and the Supabase and Google Cloud clients.
RUN npm ci --no-audit --no-fund
COPY . .
# Production mode fails closed: startup requires OAUTH_TOKEN_SECRET and
# OAUTH_BRAIN_ID (see .env.example). Secrets come from the environment.
ENV NODE_ENV=production
EXPOSE 8080
CMD ["npx", "tsx", "server.ts"]
