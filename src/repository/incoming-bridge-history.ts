import { compareOrderValues } from '../graphql/filter.js';
import type { IndexerDocument } from './types.js';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Recognize the released incoming bridge operation, optionally followed by its exclusive synchronization floor. */
export function incomingBridgeTimestampFloor(filter: unknown): number | null | undefined {
  let module = false;
  let method = false;
  let floor: number | null = null;
  function visit(node: unknown): boolean {
    if (!object(node)) return false;
    return Object.entries(node).every(([key, value]) => {
      if (key === 'and' || key === 'or') {
        return Array.isArray(value) && (key === 'and' || value.length === 1) && value.every(visit);
      }
      if (!object(value) || Object.keys(value).length !== 1) return false;
      if (key === 'module' && value.equalTo === 'bridgeMultisig') { module = true; return true; }
      if (key === 'method' && value.equalTo === 'asMulti') { method = true; return true; }
      if (key === 'timestamp' && typeof value.greaterThan === 'number' && Number.isSafeInteger(value.greaterThan)) {
        floor = floor === null ? value.greaterThan : Math.max(floor, value.greaterThan);
        return true;
      }
      return false;
    });
  }
  return visit(filter) && module && method ? floor : undefined;
}

type Position = { id: string; value: unknown };

/** Find the first row satisfying a monotone predicate in a sorted array. */
function lowerBound(rows: Position[], include: (row: Position) => boolean): number {
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const middle = start + Math.floor((end - start) / 2);
    if (include(rows[middle])) end = middle;
    else start = middle + 1;
  }
  return start;
}

function compare(left: Position, right: Position): number {
  const order = compareOrderValues(left.value, right.value, 'timestamp', 'asc');
  if (order || left.id === right.id) return order;
  return left.id < right.id ? -1 : 1;
}

/**
 * Process-local projection of every retained ETH multisig call. Rows without parsed recipient data
 * participate too. Reopening derives it from primary documents; an old writer can roll back safely.
 */
export class IncomingBridgeHistoryIndex {
  private readonly members = new Map<string, Position>();
  private sorted: Position[] | undefined;

  /** Apply a committed replacement or deletion without storing transaction bodies. */
  update(document: IndexerDocument, deleted = false): void {
    if (document.collection !== 'historyElements') return;
    if (deleted || document.data.module !== 'bridgeMultisig' || document.data.method !== 'asMulti') {
      if (this.members.delete(document.id)) this.sorted = undefined;
      return;
    }
    const value = document.timestamp ?? document.data.timestamp ?? null;
    if (this.members.get(document.id)?.value === value) return;
    this.members.set(document.id, { id: document.id, value });
    this.sorted = undefined;
  }

  /** Seek the keyset in timestamp/ID order and count the full filtered window independently of the page. */
  range(floor: number | null, direction: 'asc' | 'desc', position: Position | null) {
    const rows = this.sorted ??= [...this.members.values()].sort(compare);
    const start = floor === null ? 0 : lowerBound(rows, (row) => compareOrderValues(row.value, floor, 'timestamp', 'asc') > 0);
    const end = floor === null ? rows.length : lowerBound(rows, (row) => compareOrderValues(row.value, null, 'timestamp', 'asc') === 0);
    const asc = direction === 'asc';
    const first = !position || !asc ? start : Math.max(start, lowerBound(rows, (row) => compare(row, position) > 0));
    const last = !position || asc ? end : Math.min(end, lowerBound(rows, (row) => compare(row, position) >= 0));
    function* ids() {
      if (asc) {
        for (let i = first; i < last; i++) yield rows[i].id;
      } else {
        for (let i = last - 1; i >= first; i--) yield rows[i].id;
      }
    }
    return { count: Math.max(0, end - start), ids };
  }
}
