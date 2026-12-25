# Pinned to the tested minor version, because Bun marks its Markdown API as unstable.
FROM oven/bun:1.4 AS base

FROM base AS install
RUN mkdir -p /usr/src/app
WORKDIR /usr/src/app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM base AS builder
RUN mkdir -p /usr/src/app
WORKDIR /usr/src/app
COPY --from=install /usr/src/app/node_modules /usr/src/app/node_modules
COPY . .
RUN bun build src/index.ts --target bun --outfile ./dist/index.js
# The command that signs in to ChatGPT from inside the container
RUN bun build src/chatgpt/cli.ts --target bun --outfile ./dist/chatgpt.js

FROM base
RUN mkdir -p /usr/src/app
WORKDIR /usr/src/app
COPY --from=builder /usr/src/app/dist ./dist
COPY --from=builder /usr/src/app/drizzle ./drizzle
COPY --from=builder /usr/src/app/node_modules /usr/src/app/node_modules
COPY package.json ./
# Needs a volume at /data, or the sign-in is lost with the container
ENV CHATGPT_AUTH_FILE=/data/chatgpt.json
# 3000 is the Pi relay, which must stay private. 3001 is for sign-ins to MCP servers and only listens with PUBLIC_URL.
EXPOSE 3000 3001
CMD ["bun", "dist/index.js"]
