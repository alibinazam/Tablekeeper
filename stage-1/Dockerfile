FROM node:20-alpine
WORKDIR /app
COPY package.json server.js RUN.md ./
EXPOSE 8080
ENV NODE_ENV=production
CMD ["node", "server.js"]
