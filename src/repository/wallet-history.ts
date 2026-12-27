import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { compareOrderValues } from '../graphql/filter.js';
import type { IndexerDocument } from './types.js';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const exactly = (value: unknown, ...keys: string[]): value is Record<string, unknown> =>
  record(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

// Only exact account identifiers can use these compact ordered sources.
const account = (value: unknown): value is string =>
  typeof value === 'string' && value !== 'null' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

// Maintained mobile clients use the same three account roles, with an
// optional type set on iOS. Other predicates still use the normal policy.
export function mobileHistoryAddress(filter: unknown): string | undefined {
  if (!exactly(filter, 'or') && !exactly(filter, 'or', 'type')) return;
  if (!Array.isArray(filter.or) || filter.or.length !== 3) return;
  if ('type' in filter && (!exactly(filter.type, 'in') || !Array.isArray(filter.type.in) ||
      !filter.type.in.length || filter.type.in.length > 100 ||
      !filter.type.in.every(value => typeof value === 'string' && value.length > 0 && value !== 'null'))) return;
  let address: string | undefined;
  for (const [index, role] of ['address', 'dataFrom', 'dataTo'].entries()) {
    const branch = filter.or[index];
    if (!exactly(branch, role)) return;
    const constraint = branch[role];
    if (!exactly(constraint, 'equalTo') || !account(constraint.equalTo)) return;
    if (address !== undefined && address !== constraint.equalTo) return;
    address = constraint.equalTo;
  }
  return address;
}

// The original wallet asks for signer activity plus successful payload recipients.
export function walletHistoryAddress(filter: unknown): string | undefined {
  if (!exactly(filter, 'or') || !Array.isArray(filter.or) || filter.or.length !== 2) return;
  const [sent, received] = filter.or;
  if (!exactly(sent, 'address') || !exactly(sent.address, 'equalTo')) return;
  const address = sent.address.equalTo;
  if (!account(address) || !exactly(received, 'data', 'execution') ||
      !exactly(received.data, 'contains') || !exactly(received.data.contains, 'to') ||
      !exactly(received.execution, 'contains') || !exactly(received.execution.contains, 'success')) return;
  if (received.data.contains.to === address && received.execution.contains.success === true) return address;
}

type Position = { id: string; value: unknown };

function compare(a: Position, b: Position): number {
  const time = compareOrderValues(a.value, b.value, 'timestamp', 'asc');
  return time || (a.id === b.id ? 0 : a.id < b.id ? -1 : 1);
}

// Strictly after in ascending order, or the first excluded position in descending order.
function seek(rows: Position[], cursor: Position, ascending: boolean): number {
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const order = compare(rows[mid]!, cursor);
    if (order < 0 || (ascending && order === 0)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Rebuilt alongside the bridge projection on every Kasumi open. Retain only
 * non-signer positions. The original filter is always rechecked on the primary
 * document, so dataTo never stands in for a successful nested transfer, or vice versa.
 */
export class WalletRecipientIndex {
  private readonly recipients = new Map<string, Position[]>();
  private prepared = false;

  // Bulk loading has no ordering guarantee. Sort each account once before publication.
  async prepare(): Promise<void> {
    let processed = 0;
    for (const rows of this.recipients.values()) {
      if (rows.length > 1) rows.sort(compare);
      processed += rows.length;
      if (processed >= 4096) {
        processed = 0;
        await yieldToEventLoop();
      }
    }
    this.prepared = true;
  }

  update(document: IndexerDocument, deleted = false): void {
    if (document.collection !== 'historyElements') return;
    const { address, execution, data, dataFrom, dataTo } = document.data;
    const received = record(execution) && execution.success === true && record(data) ? data.to : undefined;
    const row = { id: document.id, value: document.timestamp ?? document.data.timestamp ?? null };
    if (dataFrom !== address && account(dataFrom)) this.apply(dataFrom, row, deleted);
    if (dataTo !== address && dataTo !== dataFrom && account(dataTo)) this.apply(dataTo, row, deleted);
    if (received !== address && received !== dataFrom && received !== dataTo && account(received)) {
      this.apply(received, row, deleted);
    }
  }

  private apply(role: string, row: Position, deleted: boolean): void {
    const rows = this.recipients.get(role) ?? [];
    if (this.prepared) {
      const index = seek(rows, row, false);
      if (deleted) {
        if (rows[index]?.id === row.id) rows.splice(index, 1);
        if (!rows.length) this.recipients.delete(role);
        return;
      }
      rows.splice(index, 0, row);
    } else rows.push(row);
    this.recipients.set(role, rows);
  }

  *ids(address: string, direction: 'asc' | 'desc', cursor: Position | null): Generator<string> {
    const rows = this.recipients.get(address) ?? [];
    const asc = direction === 'asc';
    const offset = cursor ? seek(rows, cursor, asc) : asc ? 0 : rows.length;
    if (asc) {
      for (let i = offset; i < rows.length; i++) yield rows[i]!.id;
    } else {
      for (let i = offset - 1; i >= 0; i--) yield rows[i]!.id;
    }
  }
}
