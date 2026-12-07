# SânCầu on Cloud Run: one container = Node server + Litestream (continuous SQLite backup to Cloud Storage)
FROM node:24-slim

# Litestream binary (restores the database on start, streams every change to the bucket)
ARG LITESTREAM_VERSION=0.3.13
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates wget \
  && wget -qO- "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-v${LITESTREAM_VERSION}-linux-amd64.tar.gz" | tar -xz -C /usr/local/bin \
  && apt-get purge -y wget && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

ENV NODE_ENV=production \
    PORT=8080 \
    TZ=Asia/Ho_Chi_Minh \
    DB_PATH=/data/data.db
RUN mkdir -p /data

CMD ["sh", "scripts/start.sh"]
