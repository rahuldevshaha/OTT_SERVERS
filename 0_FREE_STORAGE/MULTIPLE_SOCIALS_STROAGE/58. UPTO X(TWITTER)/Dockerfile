FROM node:20-bookworm-slim

ENV NODE_ENV=production \
    PORT=3002 \
    PROJECT_ROOT=/app

WORKDIR /app

# FFmpeg is required for video segmentation and PNG carrier decoding.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node . .
RUN mkdir -p /app/outputs /app/tmp \
    && chown -R node:node /app/outputs /app/tmp

USER node
EXPOSE 3002
CMD ["node", "server.js"]
