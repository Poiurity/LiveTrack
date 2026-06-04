FROM node:20-slim

WORKDIR /app

# Install dependencies first so the layer caches across source-only changes.
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund

# App source. node_modules and .env are excluded via .dockerignore.
COPY . ./

EXPOSE 8080

# The server runs migrations on start, then boots (see src/server.ts).
CMD ["npx", "tsx", "src/server.ts"]
