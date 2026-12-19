FROM node:22-bookworm-slim

WORKDIR /app
COPY sdk ./sdk
COPY playground ./playground

WORKDIR /app/sdk
RUN npm install && npm run build

WORKDIR /app/playground
RUN npm install

EXPOSE 5173
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0", "--port", "5173"]
