# syntax=docker/dockerfile:1

FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:24-alpine
LABEL org.opencontainers.image.source="https://github.com/gfrison/immich-tagger"
LABEL org.opencontainers.image.description="Extract tags and descriptions from Immich photos with an OpenAI-compatible vision model"
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist /app/dist
COPY prompts /app/prompts
COPY docker-entrypoint.sh /usr/local/bin/immich-tagger-entrypoint
# The data folder is the mount point; without a mount the image user must still
# be able to write .pending, .running and the lock there.
RUN chmod +x /usr/local/bin/immich-tagger-entrypoint && mkdir -p /data && chown node:node /data
USER node
WORKDIR /data
ENTRYPOINT ["immich-tagger-entrypoint"]
