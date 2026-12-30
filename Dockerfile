# Checksums from Node's v24.24.0 release. Only the target archive is fetched.
FROM scratch AS node-amd64
ADD --checksum=sha256:dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz /node.tar.gz

FROM scratch AS node-arm64
ADD --checksum=sha256:b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.gz /node.tar.gz

FROM node-${TARGETARCH} AS node-archive
FROM debian:forky-slim@sha256:bb5ddb306e3f22778718ecf5a431d5238d01301ff307429a3f0ca9f3fbd0015c AS toolchain
RUN --mount=type=bind,from=node-archive,source=/node.tar.gz,target=/node.tar.gz \
    tar -xzf /node.tar.gz --strip-components=1 --no-same-owner -C /usr/local \
    && test "$(node --version)" = v24.24.0

FROM toolchain AS dependencies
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


# Assemble runtime files before any project install hooks run.
FROM toolchain AS runtime-layout
COPY scripts/assemble-runtime.sh /assemble-runtime.sh
RUN sh /assemble-runtime.sh

FROM cgr.dev/chainguard/static@sha256:9616212efb30553fb3426d2ce6dc82ff0c0199b209052683a76401331b654b80 AS runtime
COPY --from=runtime-layout /runtime/ /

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
  CMD ["node", "-e", "const port=Number(process.env.PORT??'4350');const path=process.env.GRAPHQL_PATH??'/graphql';if(!Number.isInteger(port)||port<1||port>65535||!path.startsWith('/')||/[\\s?#]/.test(path))process.exit(1);const endpoint='http://127.0.0.1:'+port+path;import('node:child_process').then(({spawn})=>{const child=spawn(process.execPath,['dist/src/scripts/production-smoke.js',endpoint],{stdio:'ignore',env:{...process.env,POLKASWAP_INDEXER_SMOKE_TIMEOUT_MS:'4000',POLKASWAP_INDEXER_SMOKE_EXPECTED_MODE:'full'}});child.once('error',()=>process.exit(1));child.once('exit',code=>process.exit(code??1))}).catch(()=>process.exit(1))"]

CMD ["node", "dist/src/index.js"]
