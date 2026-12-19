# Stage 1: Build Developer Console static bundle
FROM node:22-bookworm-slim AS builder

ARG VITE_API_BASE_URL=http://127.0.0.1:8000
ENV VITE_API_BASE_URL=${VITE_API_BASE_URL}

WORKDIR /app/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend ./
RUN npm run build

# Stage 2: Serve static SPA cleanly
FROM caddy:2-alpine AS runtime
COPY --from=builder /app/frontend/dist /srv
RUN printf ":5174 {\n\troot * /srv\n\ttry_files {path} /index.html\n\tfile_server\n}\n" > /etc/caddy/Caddyfile
EXPOSE 5174
