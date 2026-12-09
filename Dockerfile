FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY public ./public
COPY config.json .
ENV IPTV_DATA=/data HOST=0.0.0.0 PORT=8765
# No VOLUME line: Railway rejects it. docker-compose mounts ./data, and on Railway you attach a volume at /data.
EXPOSE 8765
CMD ["node", "src/server.js"]
