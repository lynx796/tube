# syntax=docker/dockerfile:1
FROM node:26-alpine

# python3 runs the official yt-dlp zipapp (which bundles YouTube's challenge-solver scripts);
# Node, already here, is the JavaScript runtime yt-dlp uses for those challenges.
RUN apk add --no-cache python3 ca-certificates tini \
 && mkdir -p /opt/yt-dlp /data /config \
 && wget -qO /opt/yt-dlp/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
 && chmod 755 /opt/yt-dlp/yt-dlp \
 && chown -R node:node /opt/yt-dlp /data /config

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server ./server
COPY public ./public
COPY config/config.example.yml ./config/config.example.yml

ENV NODE_ENV=production \
    PORT=8080 \
    TUBE_CONFIG=/config/config.yml \
    TUBE_DATA=/data \
    YTDLP_PATH=/opt/yt-dlp/yt-dlp \
    YTDLP_ARGS="--js-runtimes node" \
    TUBE_YTDLP_AUTOUPDATE=1 \
    NODE_OPTIONS="--max-old-space-size=192 --disable-warning=ExperimentalWarning"

USER node
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=60s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/index.js"]
