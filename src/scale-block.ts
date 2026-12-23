import { compactToU8a, u8aToHex } from '@polkadot/util';
import { blake2AsHex } from '@polkadot/util-crypto';

type WireExtrinsic = {
  version?: number;
  isGeneral?: () => boolean;
  unwrap?: () => unknown;
  hash?: { toString?: () => string };
};

/** Read the complete, length-prefixed SCALE encoding supplied by a codec. */
export function canonicalCodecHex(codec: unknown, label: string): string {
  const value = (codec as { toHex?: () => unknown } | null)?.toHex?.();
  if (typeof value !== 'string' || (value.length - 2) % 2 !== 0 || !/^0x[0-9a-f]*$/i.test(value)) {
    throw new Error(`${label} did not expose canonical SCALE bytes`);
  }
  return value.toLowerCase();
}

/** The SDK’s general-v5 inner codec already writes its own version and compact length. */
function generalV5(extrinsic: WireExtrinsic): boolean {
  return extrinsic.version === 0x45 && extrinsic.isGeneral?.() === true;
}

/** Return one SCALE extrinsic, including the compact length included in the trie value. */
export function wireExtrinsicHex(extrinsic: WireExtrinsic): string {
  const codec = generalV5(extrinsic) ? extrinsic.unwrap?.() : extrinsic;
  return canonicalCodecHex(codec, 'SORA Nexus extrinsic');
}

/** Hash the same wire encoding that a node hashes when it receives the transaction. */
export function wireExtrinsicHash(extrinsic: WireExtrinsic): string | undefined {
  return generalV5(extrinsic) ? blake2AsHex(wireExtrinsicHex(extrinsic), 256) : extrinsic.hash?.toString?.();
}

/** Assemble the SCALE block from its header and extrinsics when the SDK double-wraps a general-v5 call. */
export function wireBlockHex(block: unknown, label: string): string {
  const decoded = block as { header?: unknown; extrinsics?: WireExtrinsic[] } | undefined;
  const extrinsics = decoded?.extrinsics;
  if (!Array.isArray(extrinsics) || !extrinsics.some(generalV5)) return canonicalCodecHex(block, label);
  const header = canonicalCodecHex(decoded?.header, label);
  const count = u8aToHex(compactToU8a(extrinsics.length)).slice(2);
  return header + count + extrinsics.map((extrinsic) => wireExtrinsicHex(extrinsic).slice(2)).join('');
}
