import { Metadata, TypeRegistry } from '@polkadot/types';
import { hexToU8a } from '@polkadot/util';
import type { SignedBlock } from '@polkadot/types/interfaces';
import { blake2AsHex, xxhashAsHex } from '@polkadot/util-crypto';
import soraTypes from './runtime/sora-legacy-types.json' with { type: 'json' };
import type { BurnRecoveryPolicy } from './burn-recovery.js';
import { isNonzeroCanonicalSubstrateHash } from './soraIdentity.js';

const storageKey = (pallet: string, item: string): string => xxhashAsHex(pallet, 128) + xxhashAsHex(item, 128).slice(2);
export const RECOVERY_EVENTS_KEY = storageKey('System', 'Events');
export const RECOVERY_TIMESTAMP_KEY = storageKey('Timestamp', 'Now');

/** Select execution metadata by its release witness, never by the reused spec-134 version. */
export function recoveryMetadataWitness(policy: BurnRecoveryPolicy, block: number) {
  const witness = policy.metadata.find((entry) => block >= entry.firstBlock && block <= entry.lastBlock);
  if (!witness) throw new Error('No pinned execution metadata for recovery block');
  return witness;
}

/**
 * Decode raw block/events with a fresh registry using the executing parent's metadata.
 * The execution-code hash comes from the pinned outer release witness: :code cannot
 * identify a code substitute. The caller separately verifies the recovery branch anchor.
 */
export function decodeRecoveryBlock(
  policy: BurnRecoveryPolicy,
  requestedHash: string,
  blockHeight: number,
  metadataHex: string,
  signedBlockJson: unknown,
  eventsHex: string,
  timestampHex: string,
) {
  const witness = recoveryMetadataWitness(policy, blockHeight);
  if (!/^0x(?:[0-9a-f]{2})+$/i.test(metadataHex) || blake2AsHex(metadataHex, 256) !== witness.metadataHash) {
    throw new Error('Recovery execution metadata hash mismatch');
  }
  if (!isNonzeroCanonicalSubstrateHash(requestedHash) || !/^0x(?:[0-9a-f]{2})+$/i.test(eventsHex) ||
      !/^0x[0-9a-f]{16}$/i.test(timestampHex)) throw new Error('Missing raw recovery block evidence');
  const registry = new TypeRegistry();
  registry.register(soraTypes);
  registry.setMetadata(new Metadata(registry, metadataHex as `0x${string}`));
  return decodeWithRegistry(registry, witness, requestedHash, blockHeight, signedBlockJson, eventsHex, timestampHex);
}

/** Decode every payload independently, retaining the same canonical identity and timestamp checks. */
function decodeWithRegistry(registry: TypeRegistry, witness: ReturnType<typeof recoveryMetadataWitness>,
  requestedHash: string, blockHeight: number, signedBlockJson: unknown, eventsHex: string, timestampHex: string) {
  const signedBlock = registry.createType<SignedBlock>('SignedBlock', signedBlockJson);
  if (signedBlock.block.header.hash.toHex() !== requestedHash || signedBlock.block.header.number.toNumber() !== blockHeight) {
    throw new Error('Recovery block header does not match requested identity');
  }
  // The first block executed by a reviewed upgrade must descend from its pinned enactment block.
  if (witness.enactmentBlockHash !== undefined && blockHeight === witness.firstBlock &&
      signedBlock.block.header.parentHash.toHex() !== witness.enactmentBlockHash) {
    throw new Error('Recovery runtime upgrade boundary differs from the pinned enactment block');
  }
  const events = registry.createType('Vec<EventRecord>', eventsHex);
  const timestamp = registry.createType('u64', hexToU8a(timestampHex)).toBigInt();
  if (timestamp <= 0n || timestamp > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid recovery timestamp');
  return { signedBlock, events, timestampMilliseconds: timestamp.toString(), executionCodeHash: witness.executionCodeHash, metadataHash: witness.metadataHash };
}

const MAX_DECODER_REGISTRIES = 4;
const MAX_DECODER_METADATA_BYTES = 16 * 1024 * 1024;
type DecoderEntry = { registry: TypeRegistry; metadataHex: string; bytes: number };

/**
 * Worker-owned execution registries, keyed by the exact policy and execution witness.
 * This never caches block payloads, selects a registry by specVersion, or substitutes
 * for fetching and verifying each parent's metadata. Standalone audits use the fresh
 * decodeRecoveryBlock above. SDK type-class memoization remains available, while its
 * public registry configuration methods cannot repoint a retained execution context.
 * Returned codecs belong to trusted worker code, which must not mutate their metadata
 * objects. This is not a sandbox against arbitrary JavaScript reflection or plugins.
 */
export class RecoveryBlockDecoder {
  readonly #policyJson: string;
  readonly #entries = new Map<string, DecoderEntry>();
  #metadataBytes = 0;
  #closed = false;

  constructor(policy: BurnRecoveryPolicy) {
    this.#policyJson = JSON.stringify(policy);
  }

  /** Only bounded cache counts are observable; raw metadata and registries stay private. */
  get retained() { return { registries: this.#entries.size, metadataBytes: this.#metadataBytes }; }

  /** Check the complete policy and exact raw metadata on every call, including cache hits. */
  decode(...args: Parameters<typeof decodeRecoveryBlock>): ReturnType<typeof decodeRecoveryBlock> {
    const [policy, requestedHash, blockHeight, metadataHex, signedBlockJson, eventsHex, timestampHex] = args;
    if (this.#closed) throw new Error('Recovery block decoder is closed');
    if (JSON.stringify(policy) !== this.#policyJson) throw new Error('Recovery block decoder policy changed');
    const witness = recoveryMetadataWitness(policy, blockHeight);
    if (typeof metadataHex !== 'string' || Buffer.byteLength(metadataHex) > MAX_DECODER_METADATA_BYTES ||
        !/^0x(?:[0-9a-f]{2})+$/i.test(metadataHex) || blake2AsHex(metadataHex, 256) !== witness.metadataHash) {
      throw new Error('Recovery execution metadata hash mismatch');
    }
    if (!isNonzeroCanonicalSubstrateHash(requestedHash) || !/^0x(?:[0-9a-f]{2})+$/i.test(eventsHex) ||
        !/^0x[0-9a-f]{16}$/i.test(timestampHex)) throw new Error('Missing raw recovery block evidence');
    // The complete policy is pinned above. Ranges and execution-code witnesses remain
    // distinct even when two runtimes expose identical metadata or a reused specVersion.
    const key = JSON.stringify([witness.firstBlock, witness.lastBlock, witness.executionCodeHash, witness.metadataHash]);
    let entry = this.#entries.get(key);
    if (entry) {
      if (entry.metadataHex !== metadataHex) {
        this.#entries.delete(key); this.#metadataBytes -= entry.bytes;
        throw new Error('Recovery block decoder metadata changed');
      }
      this.#entries.delete(key); this.#entries.set(key, entry);
    } else {
      const registry = new TypeRegistry();
      registry.register(soraTypes);
      registry.setMetadata(new Metadata(registry, metadataHex as `0x${string}`));
      const bytes = Buffer.byteLength(metadataHex);
      for (const method of ['register', 'setMetadata', 'setLookup', 'setKnownTypes', 'setChainProperties',
        'setSignedExtensions', 'setHasher'] as const) {
        Object.defineProperty(registry, method, { value: () => { throw new Error('Recovery execution registry is immutable'); },
          writable: false, configurable: false });
      }
      Object.freeze(registry.signedExtensions);
      Object.freeze(registry.knownTypes);
      entry = { registry, metadataHex, bytes };
      while (this.#entries.size >= MAX_DECODER_REGISTRIES || this.#metadataBytes + bytes > MAX_DECODER_METADATA_BYTES) {
        const oldest = this.#entries.keys().next().value!;
        this.#metadataBytes -= this.#entries.get(oldest)!.bytes; this.#entries.delete(oldest);
      }
      this.#entries.set(key, entry); this.#metadataBytes += bytes;
    }
    return decodeWithRegistry(entry.registry, witness, requestedHash, blockHeight, signedBlockJson, eventsHex, timestampHex);
  }

  /** Shutdown releases every retained execution context and permanently rejects late RPC completions. */
  close(): void {
    this.#closed = true;
    this.#entries.clear(); this.#metadataBytes = 0;
  }
}
