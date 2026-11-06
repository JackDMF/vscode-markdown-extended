# The test suite in Linux under a virtual screen (xvfb): VS Code's test window and
# the e2e suites' Chromium run there, so no window takes the focus on the desktop.
# Used by `npm run test:linux` (scripts/test-linux.mjs); the image is tagged by a
# hash of this file, so a change here builds it again.
# Pinned by digest, so the image does not change under a run; bump it on purpose.
FROM node:22-bookworm@sha256:7702d8aa4d5910871692af4480eb3ba86f23047a6417a44d857d06c95d060d3f
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb xauth dbus-x11 rsync chromium \
      libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgtk-3-0 libgbm1 libasound2 \
      libxss1 libxkbfile1 libsecret-1-0 libxshmfence1 libxcomposite1 libxdamage1 libxrandr2 libpango-1.0-0 \
      fonts-liberation fonts-dejavu-core fonts-noto-core \
    && rm -rf /var/lib/apt/lists/*
# The e2e suites use this browser and never download one.
ENV PUPPETEER_SKIP_DOWNLOAD=1 MTE_E2E_CHROME=/usr/bin/chromium
WORKDIR /work
