# Headless Chromium for agent checkouts, run by the agentconnect worker as a
# Cloudflare container: one container per checkout. The runtime stage comes
# last because that's the one wrangler builds on deploy.
FROM node:24-bookworm-slim AS base

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    NODE_ENV=production \
    PORT=8080

# certutil: Chromium trusts the VGS proxy CA through its NSS database.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates libnss3-tools \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
# playwright-core is pinned exactly and has no dependencies of its own.
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund \
 && npx playwright-core install --with-deps chromium-headless-shell \
 && rm -rf /var/lib/apt/lists/* /root/.npm

COPY src/main.ts src/server.ts src/browser.ts src/route-proxy.ts ./src/

RUN useradd --create-home --shell /usr/sbin/nologin browser

# The tests, against the same Chromium: docker build --target test .
FROM base AS test
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/* \
 && NODE_ENV=development npm install --no-save --no-audit --no-fund vitest@3.2.7
COPY src ./src
USER browser
RUN ./node_modules/.bin/vitest run

FROM base AS runtime
USER browser
EXPOSE 8080
CMD ["node", "src/main.ts"]
