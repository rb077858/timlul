# The WhatsApp bridge on a server (see README.md). Data (the linked accounts) lives in /app/data: mount a volume there.
FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY assets ./assets
ENV PORT=8790 DATA_DIR=/app/data
EXPOSE 8790
CMD ["node", "src/server.mjs"]
