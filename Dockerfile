FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6 AS dependencies

WORKDIR /app

COPY package.json yarn.lock .yarnrc.yml ./
RUN corepack enable && yarn install --immutable


FROM dependencies AS build

COPY tsconfig.json ./
COPY src ./src
COPY scripts/copy-runtime.mjs ./scripts/copy-runtime.mjs
RUN yarn build


FROM dependencies AS production-dependencies

# Yarn doesn't apply NODE_ENV to installs. Focus explicitly removes the build
# and test-only dependency graph while retaining native production packages.
RUN yarn workspaces focus --all --production


# Preserve the existing node UID/GID for mounted volumes. Only carry the
# runtime account, directories and Node executable into the final image.
FROM dependencies AS runtime-layout
RUN install -d -o node -g node /data /home/node \
    && install -d -o root -g root -m 0755 /opt/kasumi \
    && grep '^node:' /etc/passwd > /node.passwd \
    && grep '^node:' /etc/group > /node.group

FROM cgr.dev/chainguard/glibc-dynamic@sha256:8d154854285799e1f29d173513103a977f92d5445dd67477cda6d81c63f6042d AS runtime
COPY --from=runtime-layout /node.passwd /etc/passwd
COPY --from=runtime-layout /node.group /etc/group
COPY --from=runtime-layout /usr/local/bin/node /usr/local/bin/node
COPY --from=runtime-layout --chown=node:node /data /data
COPY --from=runtime-layout --chown=node:node /home/node /home/node
COPY --from=runtime-layout /opt/kasumi /opt/kasumi

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4350 \
    GRAPHQL_PATH=/graphql \
    HTTP_MAX_HEADER_BYTES=16384 \
    HTTP_MAX_CONNECTIONS=2048 \
    HTTP_MAX_REQUESTS_PER_SOCKET=1000 \
    RATE_LIMIT_WINDOW_MS=60000 \
    RATE_LIMIT_MAX=600 \
    RATE_LIMIT_MAX_KEYS=20000 \
    RATE_LIMIT_GLOBAL_WINDOW_MS=60000 \
    RATE_LIMIT_GLOBAL_MAX=50000 \
    GRAPHQL_HTTP_MAX_BODY_BYTES=65536 \
    GRAPHQL_HTTP_MAX_IN_FLIGHT=100 \
    GRAPHQL_MAX_DEPTH=12 \
    GRAPHQL_MAX_DOCUMENT_NODES=2000 \
    GRAPHQL_MAX_FIELDS=300 \
    GRAPHQL_MAX_ALIASES=50 \
    GRAPHQL_MAX_FRAGMENT_SPREADS=100 \
    GRAPHQL_MAX_OPERATION_COST=100000 \
    GRAPHQL_ALLOW_INTROSPECTION=false \
    GRAPHQL_WS_MAX_PAYLOAD_BYTES=65536 \
    GRAPHQL_WS_CONNECTION_INIT_TIMEOUT_MS=10000 \
    GRAPHQL_WS_MAX_CONNECTIONS=512 \
    GRAPHQL_WS_MAX_CONNECTIONS_PER_CLIENT=16 \
    GRAPHQL_WS_MAX_OPERATIONS=1024 \
    GRAPHQL_WS_MAX_OPERATIONS_PER_CONNECTION=32 \
    GRAPHQL_WS_MAX_PENDING_MESSAGES_PER_CONNECTION=64 \
    MOBILE_CONFIG_NEXUS_AVAILABLE=true \
    MOBILE_CONFIG_NEXUS_SENDS_AVAILABLE=false \
    MOBILE_CONFIG_POLKAMARKT_VISIBLE=true \
    MOBILE_CONFIG_POLKAMARKT_MUTATIONS_AVAILABLE=false \
    MOBILE_CONFIG_TAIRA_DEFAULT_VISIBLE=true \
    KASUMI_PATH=/data/polkaswap-indexer.kasumi \
    KASUMI_NATIVE_MODULE=/opt/kasumi/kasumi_live_node.node

STOPSIGNAL SIGTERM
# Compose supplies complete exec-form commands. No shell or package manager
# is required. The Linux Kasumi addon is mounted read-only by the operator.
ENTRYPOINT []

COPY --from=production-dependencies --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node LICENSE ./LICENSE

USER node

EXPOSE 4350

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "const port=Number(process.env.PORT??'4350');const path=process.env.GRAPHQL_PATH??'/graphql';if(!Number.isInteger(port)||port<1||port>65535||!path.startsWith('/')||/[\\s?#]/.test(path))process.exit(1);const endpoint='http://127.0.0.1:'+port+path;import('node:child_process').then(({spawn})=>{const child=spawn(process.execPath,['dist/src/scripts/production-smoke.js',endpoint],{stdio:'ignore',env:{...process.env,POLKASWAP_INDEXER_SMOKE_TIMEOUT_MS:'4000'}});child.once('error',()=>process.exit(1));child.once('exit',code=>process.exit(code??1))}).catch(()=>process.exit(1))"]

CMD ["node", "dist/src/index.js"]
