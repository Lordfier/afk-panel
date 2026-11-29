FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
RUN mkdir -p /data && chown node:node /data
ENV PORT=7860
ENV DATA_DIR=/data
ENV NODE_ENV=production
EXPOSE 7860
CMD ["node", "server.js"]
