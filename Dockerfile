FROM node:24-alpine

# tini forwards SIGTERM to Node and reaps child processes.
RUN apk add --no-cache tini

WORKDIR /app
# Node 24 runs TypeScript directly (type stripping). No build step and no npm packages are needed.
COPY package.json ./
COPY src ./src

ENV NODE_ENV=production \
    DB_PATH=/data/abs-auto-kindle.db

VOLUME /data

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--disable-warning=ExperimentalWarning", "src/abs-auto-kindle.ts"]
