# Stage 1: Build @yourvideo/client-sdk and Playground static bundle
FROM node:22-bookworm-slim AS builder

ARG VITE_CONTROL_API_URL=http://127.0.0.1:8000
ENV VITE_CONTROL_API_URL=${VITE_CONTROL_API_URL}

WORKDIR /app
COPY sdk ./sdk
COPY playground ./playground

WORKDIR /app/sdk
RUN npm ci && npm run build

WORKDIR /app/playground
RUN npm ci && npm run build

# Stage 2: Serve static SPA cleanly
FROM caddy:2-alpine AS runtime
COPY --from=builder /app/playground/dist /srv
RUN printf ":5173 {\n\troot * /srv\n\ttry_files {path} /index.html\n\tfile_server\n}\n" > /etc/caddy/Caddyfile
EXPOSE 5173
