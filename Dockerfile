# Agent Office 3D, deploy atrás de proxy reverso (Coolify/Traefik).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ENV AGENT_OFFICE_OFFICE_ONLY=1
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production \
    AGENT_OFFICE_HOME=/data
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:4317/api/health >/dev/null || exit 1
# Variáveis: AGENT_OFFICE_TOKEN, AGENT_OFFICE_VIEWER_USER, AGENT_OFFICE_VIEWER_PASSWORD, AGENT_OFFICE_ALLOWED_HOSTS
CMD ["node", "dist-server/server.mjs", "--host", "0.0.0.0", "--allow-remote", "--quiet"]
