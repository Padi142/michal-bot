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
# Playwright loads files of its own at runtime, so it stays in node_modules
RUN bun build src/index.ts --target bun --external playwright-core --outfile ./dist/index.js
# The command that signs in to ChatGPT from inside the container
RUN bun build src/chatgpt/cli.ts --target bun --outfile ./dist/chatgpt.js

FROM base
RUN mkdir -p /usr/src/app
WORKDIR /usr/src/app
# The browser comes before the app, so that a normal deployment doesn't download it again.
# Its version must match playwright-core, which is why it is installed by Playwright.
COPY --from=install /usr/src/app/node_modules/playwright-core /tmp/playwright-core
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini \
    && PLAYWRIGHT_BROWSERS_PATH=/opt/browser bun /tmp/playwright-core/cli.js install --with-deps --only-shell chromium \
    && ln -s /opt/browser/chromium_headless_shell-*/chrome-headless-shell-linux*/chrome-headless-shell /opt/browser/chromium \
    && useradd --system --user-group --no-create-home --shell /usr/sbin/nologin browser \
    && rm -rf /tmp/playwright-core /var/lib/apt/lists/*
COPY docker/browser.sh /usr/local/bin/michal-browser
ENV BROWSER_EXECUTABLE=/usr/local/bin/michal-browser
COPY --from=builder /usr/src/app/dist ./dist
COPY --from=builder /usr/src/app/drizzle ./drizzle
COPY --from=builder /usr/src/app/node_modules /usr/src/app/node_modules
COPY package.json ./
# Needs a volume at /data, or the sign-in is lost with the container
ENV CHATGPT_AUTH_FILE=/data/chatgpt.json
# 3000 is the Pi relay, which must stay private. 3001 is for sign-ins to MCP servers and only listens with PUBLIC_URL.
EXPOSE 3000 3001
# Cleans up after browser processes, which Bun as the first process would not do
ENTRYPOINT ["tini", "--", "docker-entrypoint.sh"]
CMD ["bun", "dist/index.js"]
