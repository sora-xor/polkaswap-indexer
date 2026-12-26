import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

const readProjectFile = (name: string): Promise<string> => readFile(new URL(`../${name}`, import.meta.url), 'utf8');

const composeService = (compose: string, name: string): string => {
  const marker = `\n  ${name}:\n`;
  const start = compose.indexOf(marker);
  if (start < 0) throw new Error(`Missing Compose service: ${name}`);
  const body = compose.slice(start + 1);
  const nextService = body.slice(marker.length - 1).search(/\n  [a-zA-Z0-9][a-zA-Z0-9-]*:\n|\nvolumes:\n/);
  return nextService < 0 ? body : body.slice(0, marker.length - 1 + nextService);
};

describe('production container contract', () => {
  it('uses an immutable install and a production-only non-root runtime', async () => {
    const dockerfile = await readProjectFile('Dockerfile');

    expect(dockerfile).toContain('yarn install --immutable');
    expect(dockerfile).not.toContain('|| yarn install');
    expect(dockerfile).toContain('yarn workspaces focus --all --production');
    expect(dockerfile).toContain('COPY --from=production-dependencies --chown=node:node /app/node_modules');
    const assembler = await readProjectFile('scripts/assemble-runtime.sh');
    expect(assembler).toContain('install -d -o 1000 -g 1000 "$root/data" "$root/home/node"');
    expect(assembler).toContain('node:x:1000:1000:');
    expect(dockerfile).toContain('KASUMI_PATH=/data/polkaswap-indexer.kasumi');
    expect(dockerfile).toContain('KASUMI_NATIVE_MODULE=/opt/kasumi/kasumi_live_node.node');
    expect(dockerfile).not.toMatch(/rocksdb/i);
    expect(dockerfile).toContain('MOBILE_CONFIG_TAIRA_DEFAULT_VISIBLE=true');
    expect(dockerfile).toContain('COPY --chown=node:node LICENSE ./LICENSE');
    expect(dockerfile).toMatch(/\nUSER node\n/);
    expect(dockerfile).toContain('STOPSIGNAL SIGTERM');
    expect(dockerfile).toMatch(/FROM cgr\.dev\/chainguard\/static@sha256:[a-f0-9]{64} AS runtime/);
    expect(dockerfile).toContain('FROM toolchain AS runtime-layout');
    expect(dockerfile).toContain('COPY --from=runtime-layout /runtime/ /');
    expect(assembler).toContain('install -Dm755 /usr/local/bin/node "$root/usr/local/bin/node"');
    expect(dockerfile).toContain('ENTRYPOINT []');
    expect(dockerfile).toContain('CMD ["node", "dist/src/index.js"]');
  });

  it('pins both Node downloads and retains the selected runtime package records', async () => {
    const dockerfile = await readProjectFile('Dockerfile');
    const assembler = await readProjectFile('scripts/assemble-runtime.sh');
    const hashes = [...dockerfile.matchAll(/^ADD --checksum=sha256:([a-f0-9]{64}) https:\/\/nodejs\.org\/dist\/v24\.24\.0\/node-v24\.24\.0-linux-(x64|arm64)\.tar\.gz \/node\.tar\.gz$/gm)];
    expect(hashes.map((match) => match[2]).sort()).toEqual(['arm64', 'x64']);
    expect(new Set(hashes.map((match) => match[1])).size).toBe(2);
    expect(dockerfile).toMatch(/FROM debian:forky-slim@sha256:[a-f0-9]{64} AS toolchain/);
    expect(assembler).toContain('libstdc++6)" = gcc-16');
    expect(assembler).toContain('libstdc++6)" ge 16.2.0-5');
    expect(assembler).toContain('dpkg-query -s "$package" > "$root/var/lib/dpkg/status.d/$package"');
  });

  it('exposes compiled maintenance commands that work without development dependencies', async () => {
    const packageJson = JSON.parse(await readProjectFile('package.json')) as {
      scripts?: Record<string, string>;
    };
    const expectedScripts = [
      'db:migrate:dist',
      'db:migrate:production:dist',
      'storage:migrate:postgres-to-kasumi:dist',
      'storage:verify:kasumi:dist',
      'storage:copy:kasumi:dist',
      'storage:audit:kasumi:dist',
      'storage:benchmark:kasumi:dist',
      'storage:reclaim:postgres-index-space:dist',
      'storage:cleanup:postgres-kasumi-capture:dist',
    ];

    for (const name of expectedScripts) {
      expect(packageJson.scripts?.[name]).toMatch(/^node dist\/src\//);
      expect(packageJson.scripts?.[name]).not.toContain('tsx');
    }
    expect(Object.keys(packageJson.scripts ?? {}).filter((name) => /rocksdb/i.test(name))).toEqual([]);
    const manifest = JSON.parse(await readProjectFile('package.json')) as { dependencies?: Record<string, string> };
    expect(Object.keys(manifest.dependencies ?? {})).not.toContain('@harperfast/rocksdb-js');
  });

  it('uses an exec-form healthcheck with environment-driven routing', async () => {
    const dockerfile = await readProjectFile('Dockerfile');
    const healthcheck = dockerfile
      .split('\n')
      .find((line) => line.trimStart().startsWith('CMD ["node", "-e"'));

    expect(healthcheck).toBeDefined();
    const command = JSON.parse(healthcheck!.trimStart().slice('CMD '.length)) as string[];

    expect(command.slice(0, 2)).toEqual(['node', '-e']);
    expect(() => new Function(command[2]!)).not.toThrow();
    expect(command[2]).toContain('process.env.PORT');
    expect(command[2]).toContain('process.env.GRAPHQL_PATH');
    expect(command[2]).toContain("'http://127.0.0.1:'+port+path");
    expect(command[2]).toContain(
      "spawn(process.execPath,['dist/src/scripts/production-smoke.js',endpoint]"
    );
    expect(command[2]).toContain("stdio:'ignore'");
    expect(command[2]).toContain("POLKASWAP_INDEXER_SMOKE_TIMEOUT_MS:'4000'");
    expect(command[2]).toContain("child.once('error',()=>process.exit(1))");
    expect(command[2]).toContain("child.once('exit',code=>process.exit(code??1))");
    expect(command[2]).toContain(".catch(()=>process.exit(1))");
    expect(command[2]).not.toContain('http://127.0.0.1:4350/graphql');
  });

  it('overrides standalone worker healthchecks to use the isolated readiness listener', async () => {
    const compose = await readProjectFile('docker-compose.yml');

    expect(compose).toContain('WORKER_METRICS_HOST: 127.0.0.1');
    expect(compose).toContain('WORKER_METRICS_PORT: 9464');
    expect(compose).toContain("'http://127.0.0.1:'+port+'/health'");
    expect(compose).toContain("process.env.WORKER_METRICS_PORT??'9464'");
    expect(compose.match(/stop_grace_period: 4m/g)).toHaveLength(5);
  });

  it('runs PostgreSQL migrations once before starting migration-disabled services', async () => {
    const compose = await readProjectFile('docker-compose.yml');
    const migration = composeService(compose, 'migrate');

    expect(migration).toContain('restart: "no"');
    expect(migration).toContain('condition: service_healthy');
    expect(migration).toContain('POSTGRES_MIGRATION_DATABASE_URL');
    expect(migration).toContain('POSTGRES_MIGRATION_QUERY_TIMEOUT_MS');
    expect(migration).toContain('POSTGRES_MIGRATION_STATEMENT_TIMEOUT_MS');
    expect(migration).toContain('disable: true');
    expect(migration).toContain('["node", "dist/src/db/migrate.js"]');
    expect(migration).not.toContain('ports:');

    for (const serviceName of ['api', 'worker']) {
      const service = composeService(compose, serviceName);
      expect(service).toContain('migrate:');
      expect(service).toContain('condition: service_completed_successfully');
      expect(service).toContain('SKIP_POSTGRES_MIGRATION: "true"');
    }

    expect(composeService(compose, 'api')).toContain('POSTGRES_API_DATABASE_URL');
    expect(composeService(compose, 'worker')).toContain('POSTGRES_WORKER_DATABASE_URL');
  });

  it('isolates the production migration owner from migration-disabled runtime roles', async () => {
    const compose = await readProjectFile('docker-compose.production.yml');
    const migration = composeService(compose, 'migrate');
    const api = composeService(compose, 'api');
    const worker = composeService(compose, 'worker');

    expect(compose.match(/<<: \*runtime-security/g)).toHaveLength(3);
    expect(migration).toContain('restart: "no"');
    expect(migration).toContain('["node", "dist/src/scripts/production-migrate.js"]');
    expect(migration).toContain('POLKASWAP_MIGRATION_OWNER_DATABASE_URL:?');
    expect(migration).toContain('POLKASWAP_API_DATABASE_URL:?');
    expect(migration).toContain('POLKASWAP_WORKER_DATABASE_URL:?');
    expect(migration).toContain('disable: true');
    expect(migration).not.toContain('SKIP_POSTGRES_MIGRATION');
    expect(migration).not.toContain('ports:');

    for (const service of [api, worker]) {
      expect(service).toContain('depends_on:\n      migrate:\n        condition: service_completed_successfully');
      expect(service).toContain('SKIP_POSTGRES_MIGRATION: "true"');
      expect(service).not.toContain('POLKASWAP_MIGRATION_OWNER_DATABASE_URL');
    }

    expect(api).toContain('POLKASWAP_API_DATABASE_URL:?');
    expect(api).not.toContain('POLKASWAP_WORKER_DATABASE_URL');
    expect(api).toContain('command: ["node", "dist/src/index.js"]');
    expect(api).not.toContain('entrypoint:');
    expect(api).not.toContain('dist/src/db/migrate.js');
    expect(worker).toContain('POLKASWAP_WORKER_DATABASE_URL:?');
    expect(worker).not.toContain('POLKASWAP_API_DATABASE_URL');
    expect(worker).toContain('command: ["node", "dist/src/worker/index.js"]');
    expect(worker).not.toContain('entrypoint:');
    expect(worker).not.toContain('dist/src/db/migrate.js');
    expect(compose).not.toContain('POLKASWAP_DATABASE_URL');
  });

  it('keeps production shutdown and logs bounded without documenting credential-rendering validation', async () => {
    const compose = await readProjectFile('docker-compose.production.yml');
    const readme = await readProjectFile('README.md');

    expect(compose).toContain('stop_grace_period: 4m');
    expect(compose).toContain('logging: *bounded-logging');
    expect(compose).toContain('max-size: "10m"');
    expect(compose).toContain('max-file: "5"');
    expect(readme).toContain('docker compose -f docker-compose.production.yml config --quiet');
    expect(readme).toContain('docker compose -f docker-compose.production.yml config --no-interpolate');
    expect(readme).not.toMatch(/docker compose -f docker-compose\.production\.yml config\s*\n/);
  });

  it('keeps the PostgreSQL and Kasumi Compose profiles mutually exclusive', async () => {
    const compose = await readProjectFile('docker-compose.yml');

    for (const serviceName of ['postgres', 'migrate', 'api', 'worker']) {
      const service = composeService(compose, serviceName);
      expect(service).toMatch(/profiles:\n\s+- postgres(?:\n|$)/);
      expect(service).not.toMatch(/profiles:\n\s+- kasumi(?:\n|$)/);
    }

    const combined = composeService(compose, 'combined-kasumi');
    expect(combined).toMatch(/profiles:\n\s+- kasumi(?:\n|$)/);
    expect(combined).not.toMatch(/profiles:\n\s+- postgres(?:\n|$)/);
    expect(combined).toContain('STORAGE_ENGINE: kasumi');
    expect(combined).toContain('target: /opt/kasumi/kasumi_live_node.node');
    expect(combined).toContain('read_only: true');
    expect(combined).toContain('create_host_path: false');
    expect(compose.match(/\n\s+profiles:\n\s+- postgres\n/g)).toHaveLength(4);
    expect(compose.match(/\n\s+profiles:\n\s+- kasumi\n/g)).toHaveLength(1);
    expect(compose).not.toMatch(/rocksdb/i);
  });

  it('documents profile-wide deployment and targeted development commands', async () => {
    const readme = await readProjectFile('README.md');

    expect(readme).toContain('docker compose --profile postgres up --build');
    expect(readme).toContain('docker compose --profile kasumi up --build');
    expect(readme).toContain('docker compose up postgres');
    expect(readme).toContain('docker compose up api worker --build');
    expect(readme).toMatch(/Do not enable\s+both complete profiles together/);
  });

  it('bounds service logs without coupling the Kasumi profile to PostgreSQL', async () => {
    const compose = await readProjectFile('docker-compose.yml');
    const combined = composeService(compose, 'combined-kasumi');

    expect(compose).toContain('driver: local');
    expect(compose).toContain('max-size: "${DOCKER_LOG_MAX_SIZE:-10m}"');
    expect(compose).toContain('max-file: "${DOCKER_LOG_MAX_FILE:-5}"');
    expect(compose.match(/logging: \*bounded-logging/g)).toHaveLength(5);
    expect(combined).toContain('- kasumi');
    expect(combined).not.toContain('depends_on:');
    expect(combined).not.toContain('SKIP_POSTGRES_MIGRATION');
    expect(combined).not.toContain('DATABASE_URL');
  });

  it('publishes development Postgres only on loopback', async () => {
    const compose = await readProjectFile('docker-compose.yml');
    const postgresService = compose.slice(compose.indexOf('  postgres:'), compose.indexOf('\n  api:'));

    expect(postgresService).toContain('"127.0.0.1:5432:5432"');
    expect(postgresService).not.toMatch(/^\s+-\s+["']?5432:5432/m);
    expect(postgresService).not.toContain('0.0.0.0:5432:5432');
  });

  it('excludes host dependencies, secrets, databases, and development artifacts', async () => {
    const dockerignore = await readProjectFile('.dockerignore');

    for (const pattern of [
      'node_modules/',
      '.git/',
      '.env',
      '*.pem',
      '/data/',
      '/kasumi/',
      '/rocksdb/',
      '/backups/',
      '*.kasumi',
      '*.rocksdb',
      '/logs/',
      '/tests/',
      '/dist/',
      '/.playwright-cli/',
    ]) {
      expect(dockerignore).toContain(pattern);
    }

    expect(dockerignore).toContain('!.yarn/releases/**');
    expect(dockerignore).toContain('!.yarn/plugins/**');
    expect(dockerignore).toContain('!.yarn/patches/**');
    expect(dockerignore).not.toMatch(/^package\.json\/?$/m);
    expect(dockerignore).not.toMatch(/^yarn\.lock\/?$/m);
    expect(dockerignore).not.toMatch(/^src\/?$/m);
    expect(dockerignore).not.toMatch(/^tsconfig\.json\/?$/m);
  });

  it('ignores runtime databases, backups, checkpoints, and generated output', async () => {
    const gitignore = await readProjectFile('.gitignore');

    for (const pattern of [
      '/data/',
      '/kasumi/',
      '/rocksdb/',
      '/backups/',
      '/checkpoints/',
      '/output/',
      '*.kasumi',
      '*.rocksdb',
      '**/*-backups/',
      '**/*-checkpoints/',
    ]) {
      expect(gitignore).toContain(pattern);
    }
  });

  it('builds the release image without RocksDB and checks its Kasumi storage boundary in CI', async () => {
    const workflow = await readProjectFile('.github/workflows/ci.yml');

    expect(workflow).toContain('docker build --tag polkaswap-indexer:ci .');
    expect(workflow).toContain('docker run --rm --entrypoint node polkaswap-indexer:ci');
    expect(workflow).toContain("'@sora-substrate/type-definitions','@harperfast/rocksdb-js']");
    expect(workflow).toContain('loadKasumiBinding(process.env.KASUMI_NATIVE_MODULE)');
    expect(workflow).toContain('image must expect a mounted Kasumi addon and ship none');
    expect(workflow).toContain('RocksDB support was removed');
    expect(workflow).toContain('docker compose --profile postgres config --quiet');
    expect(workflow).toContain('docker compose --profile kasumi config --quiet');
    expect(workflow).not.toContain("import('@harperfast/rocksdb-js')");
  });
});
