import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { decodeAddress, encodeAddress } from '@polkadot/util-crypto';

export const genesisHash = '0x7e4e32d0feafd4f9c9414b0be86373f9a1efa904809b683453a9af6856d38ad5';
export const isHash = (s) => typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s);
export function accountId(value) {
  const bytes = decodeAddress(value);
  if (bytes.length !== 32) throw Error('Expected AccountId32');
  return encodeAddress(bytes, 69);
}

export function openIndex(file, readOnly = false) {
  const db = new DatabaseSync(file, { readOnly, timeout: 5000 });
  if (!readOnly) {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS progress(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), height INTEGER NOT NULL, hash TEXT NOT NULL,
        finalized INTEGER NOT NULL, checked INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS history(
        account TEXT NOT NULL, block INTEGER NOT NULL, xt INTEGER NOT NULL, event INTEGER NOT NULL,
        hash TEXT NOT NULL, ordinal INTEGER NOT NULL, timestamp INTEGER NOT NULL,
        sender TEXT NOT NULL, recipient TEXT NOT NULL, amount TEXT NOT NULL, fee TEXT, success INTEGER NOT NULL,
        PRIMARY KEY(account,block,xt,event)
      ) WITHOUT ROWID, STRICT;
      CREATE INDEX IF NOT EXISTS history_hash ON history(account,hash,block,xt,event);`);
    db.prepare('INSERT OR IGNORE INTO progress VALUES(1,0,?,0,0)').run(genesisHash);
  }
  return db;
}
export function checkpoint(db) {
  return db.prepare('SELECT height,hash,finalized,checked FROM progress WHERE singleton=1').get();
}

// No page can observe a block before all its rows are present. A second writer
// or a resumed process must prove it extends the committed parent.
export function appendBlocks(db, blocks, finalized, checked) {
  const insert = db.prepare('INSERT INTO history VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN IMMEDIATE');
  try {
    let { height, hash } = checkpoint(db);
    for (const block of blocks) {
      if (block.height !== height + 1 || block.parent !== hash || !isHash(block.hash) || block.height > finalized)
        throw Error('Discontinuous or unfinalized canonical history at ' + block.height);
      for (const r of block.rows)
        insert.run(
          r.account,
          block.height,
          r.xt,
          r.event,
          r.hash,
          r.ordinal,
          block.timestamp,
          r.from,
          r.to,
          r.amount,
          r.fee,
          Number(r.success),
        );
      height = block.height;
      hash = block.hash;
    }
    if (height > finalized) throw Error('Finality behind checkpoint');
    db.prepare('UPDATE progress SET height=?,hash=?,finalized=?,checked=? WHERE singleton=1').run(
      height,
      hash,
      finalized,
      checked,
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class FeedError extends Error {
  constructor(status, message, coverage) {
    super(message);
    this.status = status;
    this.coverage = coverage;
  }
}
function number(value, max) {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || Number(value) > max) throw new FeedError(400, 'Invalid integer');
  return Number(value);
}
export function readPage(db, address, params, now = Math.floor(Date.now() / 1000)) {
  let owner;
  try {
    owner = accountId(address);
  } catch {
    throw new FeedError(400, 'Invalid account');
  }
  const { height, finalized, checked } = checkpoint(db);
  // A stopped or catching-up writer must not advertise an empty or complete history.
  if (height === 0 || height < finalized || checked < now - 90 || checked > now + 10)
    throw new FeedError(503, 'Canonical XOR history is synchronizing', {
      genesisHash,
      fromBlock: 1,
      throughBlock: height,
      finalizedBlock: finalized,
      complete: false,
    });
  const first = number(params.get('first') ?? '20', 100);
  if (!first) throw new FeedError(400, 'Invalid page size');
  const hash = params.get('hash');
  if (hash !== null && !isHash(hash)) throw new FeedError(400, 'Invalid hash');
  const scope = createHash('sha256')
    .update(genesisHash + '/' + owner + '/' + (hash ?? ''))
    .digest('hex')
    .slice(0, 32);
  let through = number(params.get('throughBlock') ?? String(height), height),
    key;
  if (!through) throw new FeedError(400, 'Invalid snapshot');
  if (params.has('after')) {
    try {
      const cursor = params.get('after');
      if (cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw Error();
      const [version, binding, snapshot, ...position] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (
        version !== 1 ||
        binding !== scope ||
        !Number.isSafeInteger(snapshot) ||
        snapshot < 1 ||
        snapshot > height ||
        (params.has('throughBlock') && through !== snapshot) ||
        position.length !== 3 ||
        position.some((n) => !Number.isSafeInteger(n) || n < 0) ||
        position[0] < 1 ||
        position[0] > snapshot
      )
        throw Error();
      through = snapshot;
      key = position;
    } catch {
      throw new FeedError(400, 'Invalid history cursor');
    }
  }
  const args = [owner, through];
  let where = 'account=? AND block<=?';
  if (hash) {
    where += ' AND hash=?';
    args.push(hash);
  }
  if (key) {
    where += ' AND (block,xt,event)<(?,?,?)';
    args.push(...key);
  }
  const rows = db
    .prepare('SELECT * FROM history WHERE ' + where + ' ORDER BY block DESC,xt DESC,event DESC LIMIT ?')
    .all(...args, first + 1);
  return {
    genesisHash,
    fromBlock: 1,
    throughBlock: through,
    complete: true,
    hasNextPage: rows.length > first,
    edges: rows.slice(0, first).map((r) => ({
      cursor: Buffer.from(JSON.stringify([1, scope, through, r.block, r.xt, r.event])).toString('base64url'),
      node: {
        hash: r.hash,
        block: r.block,
        ordinal: r.ordinal,
        timestamp: r.timestamp,
        from: r.sender,
        to: r.recipient,
        amount: r.amount,
        fee: r.fee,
        success: Boolean(r.success),
      },
    })),
  };
}
