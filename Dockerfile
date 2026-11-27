FROM node:20-alpine
COPY . /repo
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data && chown -R app:app /repo /data
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/data
USER app
EXPOSE 3000
CMD ["sh", "-c", "if [ -f /repo/job-roulette/server.js ]; then cd /repo/job-roulette; else cd /repo; fi; exec node server.js"]
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1 || exit 1
