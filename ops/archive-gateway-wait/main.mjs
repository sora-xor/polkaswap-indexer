/** ExecStartPre for pi-stats-canonical-gateway.service. Uses the gateway's own reviewed transport and router. */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:https';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { ArchiveRouter } from '/srv/services/pi-stats-recovery-20261107/release/dist/src/archive-router.js';
import { httpRpc } from '/srv/services/pi-stats-recovery-20261107/release/dist/src/archive-gateway.js';
import { waitForArchive } from './wait.mjs';

const agent = new Agent({ keepAlive: true, maxSockets: 2 });

/** The gateway's fixed TLS archive endpoint, with a bounded response and no redirects or fallbacks. */
const archive = (method, params) => new Promise((resolve, reject) => {
  const req = request('https://mof2.sora.org/archive', {
    method: 'POST', agent, headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000),
  }, (res) => {
    const chunks = [];
    let size = 0;
    res.on('error', reject);
    res.on('data', (part) => {
      size += part.length;
      if (size > 65_536) { req.destroy(Error('Archive response bound')); return; }
      chunks.push(part);
    });
    res.on('end', () => {
      try {
        if (res.statusCode !== 200) throw Error(`Archive status ${res.statusCode}`);
        const body = JSON.parse(Buffer.concat(chunks));
        if (body.error || !Object.hasOwn(body, 'result')) throw Error('Archive RPC failed');
        resolve(body.result);
      } catch (error) { reject(error); }
    });
  });
  req.on('error', reject);
  req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
});

const directory = process.env.RUNTIME_DIRECTORY;
if (!directory) throw Error('RUNTIME_DIRECTORY is required');
const file = join(directory, 'releases.json');

await waitForArchive({
  verify: () => new ArchiveRouter(httpRpc('http://127.0.0.1:9944'), archive).verify(),
  // Seconds since boot: unaffected by clock changes, and /run is cleared on the same boundary.
  now: uptime,
  load: async () => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return []; } },
  save: async (releases) => {
    await writeFile(`${file}.next`, `${JSON.stringify(releases)}\n`, { mode: 0o640 });
    await rename(`${file}.next`, file);
  },
});
agent.destroy();
process.exit(0);
