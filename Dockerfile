# Production Dockerfile for Google Cloud Run with Native Stockfish UCI + Node.js 22
FROM node:22-bookworm-slim

# Install native Stockfish binary for maximum NNUE engine strength on Cloud Run
RUN apt-get update \
  && apt-get install -y --no-install-recommends stockfish ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV PORT=8080
ENV STOCKFISH_PATH=/usr/games/stockfish
ENV CHESS_DATA_DIR=/app/data

RUN mkdir -p /app/data

EXPOSE 8080

# Run Express + WebSocket + Streamable HTTP MCP (/mcp) + built React SPA
CMD ["npx", "tsx", "server.ts"]
