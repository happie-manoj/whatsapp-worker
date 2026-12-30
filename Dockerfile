FROM node:20-alpine

WORKDIR /app

RUN apk add --no-cache git ca-certificates

COPY package*.json ./
RUN npm install --omit=dev

COPY src ./src

ENV NODE_ENV=production
ENV PORT=3001
ENV AUTH_DIR=/data/auth_session

RUN mkdir -p /data/auth_session

EXPOSE 3001

CMD ["node", "src/index.mjs"]
