'use strict';
// A read-only binding that fails, for tests only: it wraps the binding under test (OFFLINE_COMPARE_TEST_INNER_ADDON,
// the in-memory fake by default) and, as a native read of a damaged block would,
// - throws from `get` once OFFLINE_COMPARE_TEST_FAIL_GET_AFTER reads have succeeded, or for every key that contains
//   OFFLINE_COMPARE_TEST_FAIL_GET_KEY;
// - throws from `rangePacked` once OFFLINE_COMPARE_TEST_FAIL_PAGE_AFTER pages have been read;
// - with OFFLINE_COMPARE_TEST_UNORDERED_PAGE=1, returns every page of more than one row with its first two rows swapped
//   (keys that do not ascend).
const inner = require(process.env.OFFLINE_COMPARE_TEST_INNER_ADDON || require('node:path').join(__dirname, 'fake-kasumi.cjs'));

const failAfter = Number(process.env.OFFLINE_COMPARE_TEST_FAIL_GET_AFTER ?? 'Infinity');
const failKey = process.env.OFFLINE_COMPARE_TEST_FAIL_GET_KEY || null;
const failPageAfter = Number(process.env.OFFLINE_COMPARE_TEST_FAIL_PAGE_AFTER ?? 'Infinity');
const unordered = process.env.OFFLINE_COMPARE_TEST_UNORDERED_PAGE === '1';
let reads = 0;
let pages = 0;

/** The rows of a packed page (u32be key length, key, u32be value length, value) as [start, end) offsets. */
function rowsOf(page) {
  const rows = [];
  for (let offset = 0; offset < page.length;) {
    const start = offset;
    offset += 4 + page.readUInt32BE(offset);
    offset += 4 + page.readUInt32BE(offset);
    rows.push([start, offset]);
  }
  return rows;
}

class ReadOnlyLiveDatabase {
  static open(directory, options) {
    const database = inner.ReadOnlyLiveDatabase.open(directory, options);
    return {
      sequence: () => database.sequence(),
      sequenceBounds: () => database.sequenceBounds(),
      rangePacked: (range) => {
        if (pages >= failPageAfter) throw new Error('injected page failure: short read');
        pages += 1;
        const page = Buffer.from(database.rangePacked(range));
        const rows = rowsOf(page);
        if (!unordered || rows.length < 2) return page;
        const [first, second] = rows;
        return Buffer.concat([page.subarray(second[0], second[1]), page.subarray(first[0], first[1]), page.subarray(second[1])]);
      },
      close: () => database.close(),
      get: (key) => {
        if (reads >= failAfter || (failKey !== null && Buffer.from(key).includes(failKey))) throw new Error('injected read failure: block checksum mismatch');
        reads += 1;
        return database.get(key);
      },
    };
  }
}

module.exports = { ...inner, ReadOnlyLiveDatabase };
