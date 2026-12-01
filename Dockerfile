# CodeNest image for hosting (Render, Railway, Fly.io, any VPS).
# Includes the compilers/interpreters the Run button needs: g++, gcc, Java (JDK) and Python 3.
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends g++ gcc libc6-dev python3 default-jdk-headless \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && mkdir -p data && chown -R node:node /app

# Never run user programs as root.
USER node
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
CMD ["node", "server.js"]
