# Build context is moneyplughub/growth (see compose.yaml).
FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
RUN mkdir -p /out && chown node:node /out
USER node
# Node 24 runs the .ts entry points directly (type stripping); there is no build step.
CMD ["node", "src/autonomousIntake.ts"]
