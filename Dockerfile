# syntax=docker/dockerfile:1
FROM node:22-alpine AS workspace
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY api/package.json api/
COPY runtime/package.json runtime/
COPY worker/package.json worker/
COPY web/package.json web/

FROM workspace AS web-build
RUN pnpm --filter @pivideo/web install --frozen-lockfile
COPY web/ web/
RUN pnpm --filter @pivideo/web build

FROM nginx:stable-alpine AS web
COPY --from=web-build /app/web/dist/ /usr/share/nginx/html/
COPY <<'NGINX' /etc/nginx/conf.d/default.conf
server {
    listen 80;
    root /usr/share/nginx/html;
    location / { try_files $uri $uri/ /index.html; }
    location ~ ^/(api|files)/ {
        resolver 127.0.0.11 valid=10s ipv6=off;
        set $api http://api:3100;
        proxy_pass $api;
        proxy_set_header Host $http_host;
        proxy_read_timeout 30m;
        proxy_buffering off;
    }
}
NGINX
RUN nginx -t

# API 和 worker 均以 TS 源码运行，保留各自的 tsx 和工作区软链接。
FROM workspace AS backend
RUN apk add --no-cache ffmpeg font-noto-cjk su-exec \
    && pnpm --filter @pivideo/api... --filter @pivideo/worker... install --frozen-lockfile \
    && mkdir -p /app/storage && chown node:node /app/storage
COPY api/ api/
COPY runtime/ runtime/
COPY worker/ worker/
ENV NODE_ENV=production PIVIDEO_HOST=0.0.0.0 PORT=3100
# Linux 首次绑定的空目录可能属于 root。只处理该空目录，保留现有素材的权限。
COPY <<'START' /usr/local/bin/pivideo
set -eu
if [ "$(stat -c %u /app/storage)" = 0 ] && [ -z "$(ls -A /app/storage)" ]; then
    chown node:node /app/storage
fi
exec su-exec "$(stat -c '%u:%g' /app/storage)" "$@"
START
RUN sed -i 's/\r$//' /usr/local/bin/pivideo
ENTRYPOINT ["sh", "/usr/local/bin/pivideo"]
EXPOSE 3100
CMD ["api/node_modules/.bin/tsx", "api/src/index.ts"]
