# Node, this service and nothing else: no shell, no package manager, not root.
FROM node:24-trixie AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY plugin plugin
RUN python3 -m zipfile -c silicon-plugin.zip plugin/plugin.json plugin/mcp.json && rm -r plugin
COPY server.js login.py GUIDE.md ./
COPY src src

FROM gcr.io/distroless/nodejs24-debian13:nonroot
WORKDIR /app
COPY --from=build /app /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
EXPOSE 8080
ENTRYPOINT ["/nodejs/bin/node", "/app/server.js"]
CMD ["serve"]
# Last, because everything after it is built anew for each commit.
ARG GIT_COMMIT_SHA=unknown
ENV GIT_COMMIT_SHA=$GIT_COMMIT_SHA
