FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js db.js mail.js inbox.js xauth.js discordauth.js push.js schema.sql ./
COPY public ./public
EXPOSE 3000
USER node
CMD ["node", "server.js"]
