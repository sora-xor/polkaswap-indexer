import type { IndexerDocument, IndexerRepository } from './repository/types.js';

const PREFIX = 'historyWireAlias-v1:';
const HASH = /^0x[0-9a-f]{64}$/;

/** A history alias binds an actual wire hash to the existing physical HistoryElement ID. */
export function isHistoryWireAlias(id: string): boolean {
  return id.startsWith(PREFIX) && HASH.test(id.slice(PREFIX.length));
}

/** Persist a secondary lookup for affected transactions alongside the history document. */
export function historyWireAlias(history: IndexerDocument): IndexerDocument | undefined {
  const wire = history.data.historyWireHashV1;
  if (typeof wire !== 'string' || wire === history.id) return;
  if (
    history.collection !== 'historyElements' ||
    !HASH.test(wire) ||
    !HASH.test(history.id) ||
    !HASH.test(String(history.data.blockHash)) ||
    !Number.isSafeInteger(history.blockHeight)
  ) {
    throw new Error('Invalid wire transaction history identity');
  }
  const id = PREFIX + wire;
  return {
    collection: 'updatesStreams',
    id,
    blockHeight: history.blockHeight,
    timestamp: history.timestamp,
    data: { id, wireHash: wire, historyId: history.id, blockHash: history.data.blockHash },
  };
}

type Filter = Record<string, unknown>;
function isFilter(value: unknown): value is Filter {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Visit only equality selectors and their supported logical wrappers. */
function mapHistoryIds(filter: Filter, replace: (id: unknown) => unknown): Filter {
  const result = { ...filter };
  if (isFilter(filter.id)) {
    const id = { ...filter.id };
    for (const op of ['equalTo', 'eq']) {
      if (Object.hasOwn(id, op)) id[op] = replace(id[op]);
    }
    if (Array.isArray(id.in)) id.in = [...new Set(id.in.map(replace))];
    result.id = id;
  } else if (Object.hasOwn(filter, 'id')) {
    result.id = replace(filter.id);
  }
  for (const operator of ['and', 'or']) {
    const children = filter[operator];
    if (Array.isArray(children))
      result[operator] = children.map((child) => (isFilter(child) ? mapHistoryIds(child, replace) : child));
  }
  return result;
}

/** Resolve canonical hash selectors to stored IDs while keeping the caller's filter for pagination cursors. */
export async function historyWireFilter(
  repository: Pick<IndexerRepository, 'getMany'>,
  filter: Filter | null | undefined,
): Promise<typeof filter> {
  if (!filter) return filter;
  const hashes = new Set<string>();
  mapHistoryIds(filter, (value) => {
    if (typeof value === 'string' && HASH.test(value)) hashes.add(value);
    return value;
  });
  if (!hashes.size) return filter;
  const aliases = await repository.getMany(
    'updatesStreams',
    [...hashes].map((hash) => PREFIX + hash),
  );
  if (!aliases.size) return filter;
  return mapHistoryIds(filter, (value) => {
    if (typeof value !== 'string') return value;
    const row = aliases.get(PREFIX + value);
    if (!row) return value;
    if (
      row.collection !== 'updatesStreams' ||
      row.id !== PREFIX + value ||
      row.data.id !== row.id ||
      row.data.wireHash !== value ||
      typeof row.data.historyId !== 'string' ||
      !HASH.test(row.data.historyId) ||
      !HASH.test(String(row.data.blockHash)) ||
      !Number.isSafeInteger(row.blockHeight)
    ) {
      throw new Error('Stored history transaction alias is inconsistent');
    }
    return row.data.historyId;
  });
}

/** Hashes and positions from an independently verified finalized extrinsics trie. */
export type HistoryWireWitness = {
  height: number;
  blockHash: string;
  index: number;
  wireHash: string;
  historyId: string;
};

/** Bind a bounded repair to existing block-matching history rows and commit both keys atomically. */
export async function repairHistoryWireAliases(
  repository: Pick<IndexerRepository, 'getMany' | 'upsertMany'>,
  witnesses: readonly HistoryWireWitness[],
): Promise<number> {
  if (!witnesses.length) return 0;
  if (
    witnesses.length > 128 ||
    new Set(witnesses.map((row) => row.historyId)).size !== witnesses.length ||
    new Set(witnesses.map((row) => row.wireHash)).size !== witnesses.length
  ) {
    throw new Error('Invalid history alias repair batch');
  }
  for (const row of witnesses) {
    if (
      ![row.blockHash, row.historyId, row.wireHash].every((hash) => HASH.test(hash)) ||
      row.wireHash === row.historyId ||
      !Number.isSafeInteger(row.index) ||
      row.index < 0 ||
      !Number.isSafeInteger(row.height) ||
      row.height <= 0
    ) {
      throw new Error('Invalid historical wire witness');
    }
  }
  const docs = await repository.getMany(
    'historyElements',
    witnesses.flatMap((row) => [row.historyId, row.wireHash]),
  );
  const aliases = await repository.getMany(
    'updatesStreams',
    witnesses.map((row) => PREFIX + row.wireHash),
  );
  const writes: IndexerDocument[] = [];
  for (const witness of witnesses) {
    const history = docs.get(witness.historyId);
    if (
      !history ||
      docs.has(witness.wireHash) ||
      history.blockHeight !== witness.height ||
      history.data.id !== witness.historyId ||
      history.data.blockHash !== witness.blockHash ||
      (history.data.historyWireHashV1 !== undefined && history.data.historyWireHashV1 !== witness.wireHash)
    ) {
      throw new Error('Historical wire alias conflicts with retained history');
    }
    const updated = { ...history, data: { ...history.data, historyWireHashV1: witness.wireHash } };
    const alias = historyWireAlias(updated)!;
    const previous = aliases.get(alias.id);
    if (
      previous &&
      (previous.data.historyId !== witness.historyId ||
        previous.data.blockHash !== witness.blockHash ||
        previous.blockHeight !== witness.height ||
        previous.data.wireHash !== witness.wireHash)
    ) {
      throw new Error('Historical wire alias already identifies a different transaction');
    }
    if (history.data.historyWireHashV1 !== witness.wireHash || !previous) writes.push(updated, alias);
  }
  if (writes.length) await repository.upsertMany(writes);
  return writes.length / 2;
}
