# Build Stage
FROM node:24.24.0-alpine AS builder
WORKDIR /app
# Retries installs that fail on transient registry errors
COPY .github/scripts/retry.sh /usr/local/bin/retry

# 1. Setup Shared Library
COPY shared ./shared
WORKDIR /app/shared
RUN retry yarn install --frozen-lockfile && yarn build

# 2. Setup Frontend
WORKDIR /app
COPY frontend/package.json frontend/yarn.lock ./frontend/
WORKDIR /app/frontend
RUN retry yarn install --frozen-lockfile

# 3. Build Frontend
COPY frontend/ .
RUN yarn build

# Production Stage
FROM nginx:alpine
COPY --from=builder /app/frontend/dist /usr/share/nginx/html
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY frontend/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh
EXPOSE 80
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["nginx", "-g", "daemon off;"]
