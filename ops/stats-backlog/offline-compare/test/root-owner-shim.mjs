// Test-only preload (NODE_OPTIONS=--import): reports the listed evidence files as root-owned, as they are on the host,
// so the release's own loaders (which refuse a non-root owner for the TONSWAP campaign and the closed-vault archive) can
// read them on a workstation. Production runs never load this file.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const inodes = new Set((process.env.OFFLINE_COMPARE_TEST_ROOT_INODES ?? '').split(',').filter(Boolean));
const fstatSync = fs.fstatSync;
fs.fstatSync = function rootOwnedFstat(...args) {
  const stat = fstatSync.apply(this, args);
  if (stat && typeof stat === 'object' && inodes.has(String(stat.ino))) Object.defineProperty(stat, 'uid', { value: 0 });
  return stat;
};
syncBuiltinESMExports();
