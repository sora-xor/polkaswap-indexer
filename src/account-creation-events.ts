import type { EventRecord } from '@polkadot/types/interfaces';
import { decodeAddress } from '@polkadot/util-crypto';

/** The event fields consumed here also match the worker's structural codec type. */
export type AccountCreationEventRecord = {
  event: Pick<EventRecord['event'], 'section' | 'method'> & {
    data: { toArray?: () => unknown[] };
  };
};

/** Decode AccountId32 bytes without depending on its SS58 display prefix or an owner ledger. */
function accountKey(value: unknown): string {
  let encoded: unknown = value;
  if (value !== null && typeof value === 'object' && !(value instanceof Uint8Array)) {
    const codec = value as { toU8a?: (isBare?: boolean) => unknown; toString?: () => string };
    if (typeof codec.toU8a === 'function') {
      encoded = codec.toU8a(true);
      if (!(encoded instanceof Uint8Array)) throw new Error('Invalid AccountId32 codec bytes');
    } else {
      encoded = codec.toString?.();
    }
  }
  if (!(encoded instanceof Uint8Array) && (typeof encoded !== 'string' || encoded.length > 128)) {
    throw new Error('Invalid AccountId32');
  }
  const bytes = decodeAddress(encoded);
  if (bytes.length !== 32) throw new Error('Invalid AccountId32');
  return Buffer.from(bytes).toString('hex');
}

/**
 * Count canonical System.NewAccount events in one complete finalized block.
 * All phases participate. Duplicate accounts within the block count once; a
 * recreation in a later block counts again. Finality belongs to the caller's
 * authenticated block input, not to an event's phase or any entitlement state.
 * A recognized malformed event throws so missing evidence cannot become zero.
 */
export function countAccountCreationEvents(records: readonly AccountCreationEventRecord[]): number {
  const accounts = new Set<string>();
  for (const [index, { event }] of records.entries()) {
    if (event.section !== 'system' || event.method !== 'NewAccount') continue;
    try {
      const values = event.data.toArray?.();
      if (!Array.isArray(values) || values.length !== 1) throw new Error('Invalid event arguments');
      accounts.add(accountKey(values[0]));
    } catch {
      throw new Error(`Invalid System.NewAccount event at index ${index}`);
    }
  }
  return accounts.size;
}
