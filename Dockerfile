FROM node:20-alpine
RUN apk add --no-cache curl
WORKDIR /app
COPY package.json server.js index.html wallpaper.mp4 ./
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "server.js"]
