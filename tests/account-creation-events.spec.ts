import { TypeRegistry } from '@polkadot/types/create';
import { encodeAddress } from '@polkadot/util-crypto';
import { describe, expect, it, vi } from 'vitest';
import { countAccountCreationEvents, type AccountCreationEventRecord } from '../src/account-creation-events.js';

vi.mock('../src/points-recovery.js', () => { throw new Error('Account creations must not read Points ownership'); });
vi.mock('../src/earlier-account-coverage.js', () => { throw new Error('Account creations must not read participant evidence'); });

const registry = new TypeRegistry();
const alice = new Uint8Array(32).fill(1);
const bob = new Uint8Array(32).fill(2);

/** Use the codec-array interface consumed from real Polkadot EventRecord values. */
function event(values: unknown[], phase: unknown = { isApplyExtrinsic: true }): AccountCreationEventRecord {
  return { phase, event: { section: 'system', method: 'NewAccount', data: { toArray: () => values } } } as AccountCreationEventRecord;
}

describe('canonical System.NewAccount event counts', () => {
  it('returns zero for a complete block without creations and ignores unrelated events', () => {
    expect(countAccountCreationEvents([])).toBe(0);
    expect(countAccountCreationEvents([
      { event: { section: 'assets', method: 'NewAccount', data: {} } },
      { event: { section: 'system', method: 'KilledAccount', data: {} } },
      { event: { section: 'balances', method: 'Endowed', data: {} } },
    ])).toBe(0);
  });

  it('reads an actual AccountId32 codec without owner or entitlement evidence', () => {
    const account = registry.createType('AccountId32', alice);
    expect(countAccountCreationEvents([event([account])])).toBe(1);
  });

  it('deduplicates one account by bytes across SS58 prefixes, hex and codec encodings', () => {
    expect(countAccountCreationEvents([
      event([registry.createType('AccountId32', alice)]),
      event([encodeAddress(alice, 69)]),
      event([encodeAddress(alice, 42)]),
      event([`0x${Buffer.from(alice).toString('hex')}`]),
      event([alice]),
      event([{ toString: () => encodeAddress(alice, 69) }]),
    ])).toBe(1);
  });

  it('counts distinct accounts while including initialization and finalization phases', () => {
    expect(countAccountCreationEvents([
      event([alice], { isInitialization: true, isApplyExtrinsic: false }),
      event([bob], { isFinalization: true, isApplyExtrinsic: false }),
    ])).toBe(2);
  });

  it('counts a recreated account again in each subsequent block without retaining state', () => {
    const input = [event([alice])];
    expect(countAccountCreationEvents(input)).toBe(1);
    expect(countAccountCreationEvents([])).toBe(0);
    expect(countAccountCreationEvents(input)).toBe(1);
  });

  it.each([
    [], [alice, bob], [undefined], [null], ['alice'], ['0x1234'], [new Uint8Array(31)],
    [new Uint8Array(33)], [{}], [{ toU8a: () => 'not bytes' }],
    [{ toU8a: () => encodeAddress(alice, 69) }],
    [{ toU8a: () => new Uint8Array(31), toString: () => encodeAddress(alice, 69) }],
    [{ toU8a: () => { throw new Error('unavailable codec'); } }],
  ])('fails closed on malformed recognized arguments %#', (...values) => {
    expect(() => countAccountCreationEvents([event([alice]), event(values)])).toThrow('Invalid System.NewAccount event at index 1');
  });

  it('fails closed if recognized event data is missing or cannot be decoded', () => {
    expect(() => countAccountCreationEvents([{ event: { section: 'system', method: 'NewAccount', data: {} } }])).toThrow('Invalid System.NewAccount event');
    expect(() => countAccountCreationEvents([{ event: { section: 'system', method: 'NewAccount', data: { toArray: () => { throw new Error('bad SCALE data'); } } } }])).toThrow('Invalid System.NewAccount event');
  });
});
