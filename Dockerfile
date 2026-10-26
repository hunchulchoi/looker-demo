FROM node:22.23.4-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts/copy-admin-assets.mjs ./scripts/copy-admin-assets.mjs
RUN npm run build

FROM node:22.23.4-bookworm-slim AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node db ./db

USER node
EXPOSE 3000

CMD ["sh", "-c", "node dist/db/migrate.js && exec node dist/server.js"]
