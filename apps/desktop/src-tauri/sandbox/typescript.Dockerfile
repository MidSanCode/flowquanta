FROM node:22-bookworm-slim
RUN npm install --global --ignore-scripts --no-fund --no-audit typescript@5.9.3 @types/node@22.20.8 \
    && tsc --version && command -v timeout
WORKDIR /tmp
USER 65534:65534
