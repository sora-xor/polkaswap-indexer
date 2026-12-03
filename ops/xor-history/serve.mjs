import { createServer } from 'node:http';
import { chmodSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { openIndex, readPage, FeedError } from './store.mjs';

const [file, socket] = process.argv.slice(2);
const db = openIndex(file, true);
if (existsSync(socket)) {
  if (!statSync(socket).isSocket()) throw Error('Refusing to replace a non-socket path');
  unlinkSync(socket);
}
const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 8192 }, (req, res) => {
  try {
    if (req.method !== 'GET') throw new FeedError(405, 'Use GET');
    if (req.url.length > 2048) throw new FeedError(414, 'Request too long');
    const u = new URL(req.url, 'http://localhost');
    const match = /^\/xor-history\/v1\/accounts\/([1-9A-HJ-NP-Za-km-z]{45,50})$/.exec(u.pathname);
    if (!match) throw new FeedError(404, 'Account route not found');
    for (const key of u.searchParams.keys())
      if (!['first', 'throughBlock', 'hash', 'after'].includes(key) || u.searchParams.getAll(key).length !== 1)
        throw new FeedError(400, 'Unknown or repeated parameter');
    const page = readPage(db, match[1], u.searchParams);
    res
      .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      .end(JSON.stringify(page));
  } catch (error) {
    if (!(error instanceof FeedError)) console.error(error.message);
    const status = error instanceof FeedError ? error.status : 503;
    res
      .writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        ...(status === 503 ? { 'Retry-After': '30' } : {}),
      })
      .end(
        JSON.stringify({
          error: error instanceof FeedError ? error.message : 'History unavailable',
          ...error.coverage,
        }),
      );
  }
});
server.listen(socket, () => chmodSync(socket, 0o660));
