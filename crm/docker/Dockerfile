# ── Stage 1: Build frontend ──────────────────────────────────────────────────
FROM node:22-alpine AS frontend-source
WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --legacy-peer-deps
COPY frontend/ ./

FROM frontend-source AS frontend-builder
RUN npm run build

# ── Stage 2: Build backend ───────────────────────────────────────────────────
FROM node:22-alpine AS backend-builder
WORKDIR /app/backend
# sharp (nén ảnh + watermark Media): trên alpine/musl cần libvips. Cài vips-dev + build tools
# để sharp có thể build từ source nếu prebuild musl không tải được (mạng/registry chặn).
RUN apk add --no-cache vips-dev build-base python3
COPY backend/package.json backend/package-lock.json ./
# Dùng `npm install` thay `npm ci` vì lock file đôi khi out of sync với package.json
# (vd: thêm package mới qua npm install --no-save trong dev). Tradeoff: build chậm hơn ~10s
# nhưng KHÔNG fail nếu lock drift. Tooling cần regenerate lock sau khi add dep.
RUN npm install --no-audit --no-fund
COPY backend/ ./
RUN DATABASE_URL="postgresql://build:build@localhost:5432/build" npx prisma generate
RUN npm run build

# Shared MCP tools bundled with the application image.
FROM node:22-alpine AS mcp-runtime
WORKDIR /bundle
COPY mcp/package.json mcp/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY mcp/src ./src

# ── Stage 3: Production image ────────────────────────────────────────────────
FROM node:22-alpine
# tzdata = zoneinfo data cho Asia/Ho_Chi_Minh (memory feedback_timezone_vietnam.md).
# Trước đây alpine không có → Node process fallback UTC → log + new Date() lệch 7h vs giờ VN.
# vips = thư viện nền runtime cho sharp (nén ảnh + watermark Media). THIẾU vips → sharp
# crash lúc require → upload ảnh 500. Phải có cả ở image production, không chỉ builder.
RUN apk add --no-cache tini ffmpeg tzdata vips xz && \
    cp /usr/share/zoneinfo/Asia/Ho_Chi_Minh /etc/localtime && \
    echo "Asia/Ho_Chi_Minh" > /etc/timezone
ENV TZ=Asia/Ho_Chi_Minh NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY LICENSE THIRD-PARTY-LICENSES.md ./

# Copy built artefacts
COPY --from=backend-builder /app/backend/dist       /app/dist
COPY --from=backend-builder /app/backend/node_modules /app/node_modules
COPY --from=backend-builder /app/backend/prisma     /app/prisma
COPY --from=backend-builder /app/backend/prisma.config.ts /app/prisma.config.ts
COPY --from=backend-builder /app/backend/package.json /app/package.json
# Scripts dev/ops (seed demo, migrate helpers) — chạy bằng `docker exec ... npx tsx scripts/...`.
COPY --from=backend-builder /app/backend/scripts    /app/scripts
COPY --from=frontend-builder /app/frontend/dist     /app/static
COPY --from=mcp-runtime /bundle /app/mcp

RUN mkdir -p /var/lib/zalo-crm/files

EXPOSE 3000
ENTRYPOINT ["/sbin/tini", "--"]
# 2026-06-02: Bỏ "prisma db push --accept-data-loss" — pattern này DROP cột mới
# (vd scheduled_at) khi schema image cũ hơn DB. Migrations chạy qua "prisma migrate deploy"
# ở deploy step thay vì auto khi container start.
CMD ["node", "dist/app.js"]
