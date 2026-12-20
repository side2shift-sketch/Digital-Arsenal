# Digital Arsenal — Production Container (Stage 4.3)
# Zero runtime npm dependencies; runs as non-root `node` user.
# Mount a persistent volume at /data/sessions and set SESSION_STORE_DIR=/data/sessions.

FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8000 \
    SESSION_STORE_DIR=/data/sessions

# Copy only runtime application files (secrets, .env, .sessions, tests excluded via .dockerignore)
COPY package.json index.html manifest.webmanifest sw.js ./
COPY assets ./assets
COPY data ./data
COPY server ./server

# Create persistent session directory with restrictive permissions owned by non-root user
RUN mkdir -p /data/sessions \
    && chown -R node:node /app /data/sessions \
    && chmod 0700 /data/sessions

USER node

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8000) + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server/index.mjs"]
