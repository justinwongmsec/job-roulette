FROM node:20-alpine

LABEL org.opencontainers.image.title="Job Roulette" \
      org.opencontainers.image.description="Hosted real-time 6-player spin wheel"

WORKDIR /app

# No dependencies to install, but keep the layer for future additions.
COPY package.json ./
COPY server.js ./
COPY public ./public

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 3000

# Tiny non-root runtime user.
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data && chown -R app:app /app /data
USER app

HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
