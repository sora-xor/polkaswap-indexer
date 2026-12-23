#!/usr/bin/env node
// Recording/replay JSON-RPC tape at the Polkadot provider (WebSocket) boundary.
//
// The indexer connects its real WsProvider/ApiPromise to ws://127.0.0.1:<port>/primary and
// /archive. Every request is keyed by method and params. Head-relative requests (no block hash)
// are pinned to an explicit, operator-controlled "virtual finalized head", so a recorded tape
// replays byte-identical chain responses for every run.
//
// Modes:
//   record  tape miss -> forwarded to the public RPC (bounded in-flight); a pruned/unknown-state
//           error falls back to the archive gateway (in-flight <= 2). Successful results and
//           deterministic public errors are appended to the tape.
//   replay  tape only; a miss is answered with an error and counted (a replay with misses is invalid).
//   live    like record, but the virtual head follows the upstream finalized head up to --cap.
//
// Read-only: only chain_*, state_* reads, system_* reads and rpc_methods are served. author_* and
// every other method are refused. No data is written anywhere except the tape directory and log.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = /^--([^=]+)=(.*)$/.exec(a);
  if (!m) throw new Error(`bad argument ${a}`);
  return [m[1], m[2]];
}));
const MODE = args.mode ?? 'replay';
if (!['record', 'replay', 'live'].includes(MODE)) throw new Error('mode must be record|replay|live');
const TAPE_DIR = args.tape;
if (!TAPE_DIR) throw new Error('--tape=<dir> is required');
const EXTRA_TAPES = (args['read-tapes'] ?? '').split(',').filter(Boolean);
const PORT = Number(args.port ?? 9944);
const PUB_URL = args.pub ?? 'wss://ws.mof.sora.org';
const ARC_URL = args.arc ?? 'wss://mof2.sora.org/archive';
const PUB_MAX = Number(args['pub-max'] ?? 6);
const ARC_MAX = Math.min(2, Number(args['arc-max'] ?? 2));
const LOG_FILE = args.log ?? null;
const CAP = args.cap ? Number(args.cap) : null;
let head = args.head ? Number(args.head) : null;

fs.mkdirSync(TAPE_DIR, { recursive: true });
const ENTRIES = path.join(TAPE_DIR, 'entries.jsonl');
const BLOBS = path.join(TAPE_DIR, 'blobs.jsonl');

/** key -> { b: blob sha, s: source } for results; key -> error object for deterministic public errors. */
const entries = new Map();
const publicErrors = new Map();
const blobs = new Map();
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const keyOf = (method, params) => `${method} ${JSON.stringify(params)}`;

function loadTape(dir) {
  for (const file of ['blobs.jsonl', 'entries.jsonl']) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) continue;
    const fd = fs.openSync(full, 'r');
    const buffer = Buffer.alloc(8 * 1024 * 1024);
    let carry = '';
    const line = (text) => {
      if (!text) return;
      if (file === 'blobs.jsonl') {
        const tab = text.indexOf('\t');
        blobs.set(text.slice(0, tab), text.slice(tab + 1));
      } else {
        const row = JSON.parse(text);
        if (row.e) publicErrors.set(row.k, row.e); else entries.set(row.k, { b: row.b, s: row.s });
      }
    };
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (n <= 0) break;
      const text = carry + buffer.toString('utf8', 0, n);
      const parts = text.split('\n');
      carry = parts.pop();
      // A multi-byte character split across reads would corrupt; tape content is ASCII JSON (hex), so this is safe.
      for (const part of parts) line(part);
    }
    line(carry);
    fs.closeSync(fd);
  }
}
for (const dir of EXTRA_TAPES) loadTape(dir);
const inheritedEntries = entries.size;
loadTape(TAPE_DIR);

const entriesOut = MODE === 'replay' ? null : fs.openSync(ENTRIES, 'a');
const blobsOut = MODE === 'replay' ? null : fs.openSync(BLOBS, 'a');
function storeResult(key, raw, source) {
  const digest = sha(raw);
  if (!blobs.has(digest)) {
    blobs.set(digest, raw);
    fs.writeSync(blobsOut, `${digest}\t${raw}\n`);
  }
  entries.set(key, { b: digest, s: source });
  fs.writeSync(entriesOut, `${JSON.stringify({ k: key, b: digest, s: source })}\n`);
}
function storePublicError(key, error) {
  publicErrors.set(key, error);
  fs.writeSync(entriesOut, `${JSON.stringify({ k: key, e: error })}\n`);
}

const stats = { mode: MODE, startedAt: new Date().toISOString(), requests: 0, hits: 0, local: 0, misses: 0, refused: 0,
  upstream: { pub: 0, arc: 0 }, upstreamErrors: { pub: 0, arc: 0 }, upstreamBytes: { pub: 0, arc: 0 },
  peakInFlight: { pub: 0, arc: 0 }, methods: {}, missKeys: [] };
const logOut = LOG_FILE ? fs.openSync(LOG_FILE, 'a') : null;
let logBuffer = [];
const log = (row) => {
  if (!logOut) return;
  logBuffer.push(JSON.stringify(row));
  if (logBuffer.length >= 512) flushLog();
};
function flushLog() {
  if (logOut && logBuffer.length) fs.writeSync(logOut, `${logBuffer.join('\n')}\n`);
  logBuffer = [];
}
setInterval(flushLog, 500).unref();

/** One upstream WebSocket with a bounded number of in-flight requests. */
class Upstream {
  constructor(name, url, max) { this.name = name; this.url = url; this.max = max; this.inFlight = 0; this.queue = []; this.pending = new Map(); this.id = 0; this.ws = null; this.opening = null; }
  connect() {
    if (this.ws?.readyState === WebSocket.OPEN) return Promise.resolve();
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { maxPayload: 256 * 1024 * 1024, handshakeTimeout: 30_000 });
      ws.on('open', () => { this.ws = ws; this.opening = null; resolve(); });
      ws.on('message', (data) => {
        const text = data.toString('utf8');
        let message;
        try { message = JSON.parse(text); } catch { return; }
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        stats.upstreamBytes[this.name] += text.length;
        waiter.resolve(message);
      });
      const fail = (error) => {
        if (this.opening) { this.opening = null; reject(error instanceof Error ? error : new Error('upstream closed')); }
        if (this.ws === ws) this.ws = null;
        for (const [, waiter] of this.pending) waiter.reject(new Error(`${this.name} upstream connection lost`));
        this.pending.clear();
      };
      ws.on('error', fail);
      ws.on('close', () => fail(new Error('closed')));
    });
    return this.opening;
  }
  async once(method, params) {
    await this.connect();
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${this.name} ${method} timed out`)); }, 90_000);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }
  /** Transport failures are retried; a JSON-RPC error response is returned as the node's answer. */
  call(method, params) {
    return new Promise((resolve, reject) => { this.queue.push({ method, params, resolve, reject }); this.pump(); });
  }
  pump() {
    while (this.inFlight < this.max && this.queue.length) {
      const job = this.queue.shift();
      this.inFlight++;
      stats.peakInFlight[this.name] = Math.max(stats.peakInFlight[this.name], this.inFlight);
      (async () => {
        let last;
        for (let attempt = 1; attempt <= 4; attempt++) {
          try {
            stats.upstream[this.name]++;
            return await this.once(job.method, job.params);
          } catch (error) {
            last = error;
            stats.upstreamErrors[this.name]++;
            await new Promise((r) => setTimeout(r, 750 * attempt));
          }
        }
        throw last;
      })().then(job.resolve, job.reject).finally(() => { this.inFlight--; this.pump(); });
    }
  }
  close() { try { this.ws?.close(); } catch { /* closing */ } }
}
const pub = new Upstream('pub', PUB_URL, PUB_MAX);
const arc = new Upstream('arc', ARC_URL, ARC_MAX);
const isMissingState = (error) => error && /State already discarded|Trie lookup error|Unknown block|UnknownBlock|header not found/i.test(String(error.message ?? ''));

const inFlightKeys = new Map();
/** @returns {{ raw: string } | { error: object }} plus accounting fields. */
async function resolveKeyed(method, params) {
  const key = keyOf(method, params);
  const hit = entries.get(key);
  if (hit) return { raw: blobs.get(hit.b), how: 'hit' };
  if (MODE === 'replay') {
    const known = publicErrors.get(key);
    if (known) return { error: known, how: 'hit' };
    stats.misses++;
    if (stats.missKeys.length < 200) stats.missKeys.push(key.slice(0, 300));
    return { error: { code: -32099, message: `rpc-tape replay miss: ${key.slice(0, 200)}` }, how: 'miss' };
  }
  // Coalesce identical concurrent requests (the two routes ask the same questions).
  const running = inFlightKeys.get(key);
  if (running) return { ...(await running), how: 'coalesced' };
  const work = (async () => {
    const started = Date.now();
    let publicError = publicErrors.get(key);
    if (!publicError) {
      const answer = await pub.call(method, params);
      if (Object.prototype.hasOwnProperty.call(answer, 'result')) {
        const raw = JSON.stringify(answer.result);
        storeResult(key, raw, 'pub');
        return { raw, how: 'pub', ms: Date.now() - started };
      }
      publicError = answer.error ?? { code: -32603, message: 'malformed upstream response' };
      storePublicError(key, publicError);
    }
    if (!isMissingState(publicError)) return { error: publicError, how: 'pub-error', ms: Date.now() - started };
    const answer = await arc.call(method, params);
    if (Object.prototype.hasOwnProperty.call(answer, 'result')) {
      const raw = JSON.stringify(answer.result);
      storeResult(key, raw, 'arc');
      return { raw, how: 'arc', ms: Date.now() - started };
    }
    return { error: answer.error ?? publicError, how: 'arc-error', ms: Date.now() - started };
  })();
  inFlightKeys.set(key, work);
  try { return await work; } finally { inFlightKeys.delete(key); }
}

async function hashAt(height) {
  const answer = await resolveKeyed('chain_getBlockHash', [height]);
  if (answer.error || !answer.raw || answer.raw === 'null') throw new Error(`no hash for block ${height}: ${JSON.stringify(answer.error ?? null)}`);
  return JSON.parse(answer.raw);
}
const headHash = () => hashAt(head);
const blockNumberParam = (value) => typeof value === 'number' ? value
  : typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value) ? Number.parseInt(value, 16)
    : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null;

const STATIC = new Set(['system_chain', 'system_properties', 'system_name', 'system_version', 'system_chainType', 'rpc_methods']);
const HASH_PINNED = new Set(['chain_getHeader', 'chain_getBlock', 'state_getRuntimeVersion', 'chain_getRuntimeVersion', 'state_getMetadata']);
const STORAGE = { state_getStorage: 1, state_getStorageHash: 1, state_getStorageSize: 1, state_queryStorageAt: 1, state_getKeysPaged: 3, state_getKeys: 1, state_call: 2, state_getPairs: 1 };
const SUBSCRIBE = { chain_subscribeFinalizedHeads: 'chain_finalizedHead', chain_subscribeNewHeads: 'chain_newHead',
  chain_subscribeNewHead: 'chain_newHead', chain_subscribeAllHeads: 'chain_allHead', state_subscribeRuntimeVersion: 'state_runtimeVersion',
  chain_subscribeRuntimeVersion: 'chain_runtimeVersion' };
const UNSUBSCRIBE = new Set(['chain_unsubscribeFinalizedHeads', 'chain_unsubscribeNewHeads', 'chain_unsubscribeNewHead',
  'chain_unsubscribeAllHeads', 'state_unsubscribeRuntimeVersion', 'chain_unsubscribeRuntimeVersion', 'state_unsubscribeStorage']);

/** Normalize one client request into an absolute (hash-pinned) tape request, or answer it locally. */
async function plan(method, input) {
  const params = Array.isArray(input) ? [...input] : [];
  if (method === 'system_health') return { local: '{"peers":8,"isSyncing":false,"shouldHavePeers":true}' };
  if (method === 'chain_getFinalizedHead' || method === 'chain_getFinalisedHead' || method === 'chain_getHead') {
    return { local: JSON.stringify(await headHash()) };
  }
  if (method === 'chain_getBlockHash') {
    if (params.length === 0 || params[0] === null || params[0] === undefined) return { local: JSON.stringify(await headHash()) };
    const height = blockNumberParam(params[0]);
    if (height === null) return { refuse: 'unsupported chain_getBlockHash parameter' };
    // The virtual chain ends at its finalized head: later blocks do not exist yet.
    if (head !== null && height > head) return { local: 'null' };
    return { method, params: [height] };
  }
  if (STATIC.has(method)) return { method, params: [] };
  if (HASH_PINNED.has(method)) {
    if (params.length === 0 || params[0] === null || params[0] === undefined) return { method, params: [await headHash()] };
    return { method, params: [params[0]] };
  }
  if (method in STORAGE) {
    const fixed = STORAGE[method];
    while (params.length < fixed) params.push(null);
    if (params.length === fixed || params[fixed] === null || params[fixed] === undefined) params[fixed] = await headHash();
    return { method, params: params.slice(0, fixed + 1) };
  }
  return { refuse: `method not served by rpc-tape: ${method}` };
}

const clients = new Set();
async function notifyHead(previous) {
  const hash = await headHash();
  const header = await resolveKeyed('chain_getHeader', [hash]);
  if (header.error) throw new Error(`no header for virtual head ${head}`);
  for (const client of clients) {
    for (const [id, kind] of client.subscriptions) {
      if (kind === 'state_runtimeVersion' || kind === 'chain_runtimeVersion') continue;
      client.sendRaw(`{"jsonrpc":"2.0","method":"${kind}","params":{"subscription":"${id}","result":${header.raw}}}`);
    }
  }
  log({ t: Date.now(), mark: 'head', from: previous, to: head });
}

async function handle(client, text) {
  let message;
  try { message = JSON.parse(text); } catch { return; }
  const { id, method } = message;
  const started = Date.now();
  stats.requests++;
  stats.methods[method] = (stats.methods[method] ?? 0) + 1;
  const reply = (raw, how, extra = {}) => {
    client.sendRaw(`{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${raw}}`);
    log({ t: started, r: client.route, m: method, how, ms: Date.now() - started, n: raw.length, ...extra });
  };
  const fail = (error, how) => {
    client.sendRaw(JSON.stringify({ jsonrpc: '2.0', id, error }));
    log({ t: started, r: client.route, m: method, how, ms: Date.now() - started, e: String(error.message).slice(0, 120) });
  };
  try {
    if (method in SUBSCRIBE) {
      const subscription = crypto.randomBytes(8).toString('hex');
      const kind = SUBSCRIBE[method];
      client.subscriptions.set(subscription, kind);
      stats.local++;
      reply(JSON.stringify(subscription), 'local');
      const hash = await headHash();
      const first = await resolveKeyed(kind.endsWith('untimeVersion') ? 'state_getRuntimeVersion' : 'chain_getHeader', [hash]);
      if (!first.error && client.subscriptions.has(subscription)) {
        client.sendRaw(`{"jsonrpc":"2.0","method":"${kind}","params":{"subscription":"${subscription}","result":${first.raw}}}`);
      }
      return;
    }
    if (UNSUBSCRIBE.has(method)) {
      client.subscriptions.delete(String(message.params?.[0]));
      stats.local++;
      return reply('true', 'local');
    }
    const planned = await plan(method, message.params);
    if (planned.refuse) { stats.refused++; return fail({ code: -32601, message: planned.refuse }, 'refused'); }
    if (planned.local !== undefined) { stats.local++; return reply(planned.local, 'local'); }
    const answer = await resolveKeyed(planned.method, planned.params);
    if (answer.how === 'hit') stats.hits++;
    if (answer.error) return fail(answer.error, answer.how);
    reply(answer.raw, answer.how, answer.ms === undefined ? {} : { up: answer.ms });
  } catch (error) {
    fail({ code: -32098, message: `rpc-tape failure: ${error instanceof Error ? error.message : String(error)}` }, 'failure');
  }
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
  try {
    if (url.pathname === '/head' && request.method === 'GET') return send(200, { head, mode: MODE });
    if (url.pathname === '/head' && request.method === 'POST') {
      const height = Number(url.searchParams.get('height'));
      if (!Number.isSafeInteger(height) || height <= 0 || (head !== null && height < head)) return send(400, { error: 'head must be a height at or above the current one' });
      const previous = head;
      head = height;
      await notifyHead(previous);
      return send(200, { head, at: Date.now() });
    }
    if (url.pathname === '/mark' && request.method === 'POST') {
      log({ t: Date.now(), mark: url.searchParams.get('label') });
      flushLog();
      return send(200, { ok: true });
    }
    if (url.pathname === '/stats') {
      flushLog();
      return send(200, { ...stats, head, entries: entries.size, inheritedEntries, publicErrors: publicErrors.size, blobs: blobs.size,
        sources: [...entries.values()].reduce((sum, row) => { sum[row.s] = (sum[row.s] ?? 0) + 1; return sum; }, {}),
        clients: clients.size, realHead: liveHead });
    }
    send(404, { error: 'not found' });
  } catch (error) { send(500, { error: error instanceof Error ? error.message : String(error) }); }
});
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 * 1024, perMessageDeflate: false });
wss.on('connection', (socket, request) => {
  const route = new URL(request.url, 'http://127.0.0.1').pathname.replace(/^\//, '') || 'primary';
  const client = { route, subscriptions: new Map(), sendRaw: (raw) => { if (socket.readyState === WebSocket.OPEN) socket.send(raw); } };
  clients.add(client);
  socket.on('message', (data) => { void handle(client, data.toString('utf8')); });
  socket.on('close', () => clients.delete(client));
  socket.on('error', () => clients.delete(client));
});

/** Live mode only: the virtual head follows the real finalized head, never beyond --cap. */
let liveHead = null;
async function followLiveHead() {
  try {
    const finalized = await pub.call('chain_getFinalizedHead', []);
    const header = await pub.call('chain_getHeader', [finalized.result]);
    const real = Number.parseInt(header.result.number, 16);
    liveHead = { height: real, at: Date.now() };
    log({ t: Date.now(), mark: 'real-head', height: real });
    const next = CAP === null ? real : Math.min(real, CAP);
    if (head === null || next > head) {
      const previous = head;
      head = next;
      await notifyHead(previous);
    }
  } catch (error) { console.error('live head poll failed', error instanceof Error ? error.message : error); }
}

if (MODE === 'live') { await followLiveHead(); setInterval(followLiveHead, 3_000); }
if (head === null) throw new Error('--head=<height> is required');
await headHash();
server.listen(PORT, '127.0.0.1', () => {
  console.log(JSON.stringify({ ready: true, mode: MODE, port: PORT, head, entries: entries.size, blobs: blobs.size, tape: TAPE_DIR }));
});
const shutdown = () => { flushLog(); pub.close(); arc.close(); server.close(); for (const socket of wss.clients) socket.terminate(); setTimeout(() => process.exit(0), 100); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
