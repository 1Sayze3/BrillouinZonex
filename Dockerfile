FROM node:22-alpine

RUN apk add --no-cache yt-dlp

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app
COPY package.json server.js app.js index.html styles.css ./
RUN mkdir -p /app/.data && chown -R node:node /app

USER node
VOLUME ["/app/.data"]
EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/me').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "server.js"]
