FROM node:22.12.0-bookworm-slim AS build-deps
WORKDIR /usr/src/app

# better-sqlite3 can compile its native module when no matching prebuild is available.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

FROM build-deps AS builder
WORKDIR /usr/src/app
COPY . .
RUN npm run build

FROM node:22.12.0-bookworm-slim AS production-deps
WORKDIR /usr/src/app

# Keep native-addon compilation tools out of the final image.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22.12.0-bookworm-slim AS runner
WORKDIR /usr/src/app
ENV NODE_ENV=production \
    PORT=3000 \
    API_PREFIX=/api/v1 \
    CONSTELLA_USER_CONFIG_DIR=/var/lib/constella/config

COPY --from=production-deps /usr/src/app/node_modules ./node_modules
COPY --from=builder /usr/src/app/package.json ./package.json
COPY --from=builder /usr/src/app/dist ./dist
COPY --from=builder /usr/src/app/config ./config
COPY --from=builder /usr/src/app/src/database/migrations ./dist/database/migrations

RUN mkdir -p /usr/src/app/data/db /usr/src/app/data/yjs /usr/src/app/uploads /usr/src/app/logs /var/lib/constella/config \
    && chown -R node:node /usr/src/app/data /usr/src/app/uploads /usr/src/app/logs /var/lib/constella

USER node
EXPOSE 3000

CMD ["node", "dist/server.js"]
