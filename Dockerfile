FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY server ./server
ENV NODE_ENV=production
ENV PORT=3400
ENV DATA_DIR=/app/data
EXPOSE 3400
CMD ["npm", "start"]
