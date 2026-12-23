'use strict';
// Benchmark-only stand-in: serves the ReadOnlyLiveDatabase contract from the real Kasumi LiveDatabase writer handle
// (OFFLINE_COMPARE_LIVE_ADDON), so range throughput can be measured on real Kasumi files before the read-only binding
// exists. It takes the writer lock and may recover the WAL, so use it only on disposable copies. It exposes only the
// latest sequence: sequenceBounds() is { checkpoint: last, last }, and any other throughSequence is refused.
const path = process.env.OFFLINE_COMPARE_LIVE_ADDON;
if (!path) throw new Error('OFFLINE_COMPARE_LIVE_ADDON must name the real Kasumi LiveDatabase addon');
const { LiveDatabase } = require(path);

class ReadOnlyLiveDatabase {
  static open(directory, options = {}) {
    const database = LiveDatabase.open(directory);
    const sequence = database.sequence();
    if (options.throughSequence !== undefined && options.throughSequence !== sequence) {
      database.close();
      throw new RangeError(`the benchmark shim exposes only sequence ${sequence}`);
    }
    return new ReadOnlyLiveDatabase(database, sequence);
  }
  constructor(database, sequence) { this.database = database; this.at = sequence; }
  sequence() { return this.at; }
  sequenceBounds() { return { checkpoint: this.at, last: this.at }; }
  get(key) { return this.database.get(key); }
  range(options) { return this.database.range(options); }
  rangePacked(options) { return this.database.rangePacked(options); }
  close() { this.database.close(); }
}

module.exports = { LiveDatabase, ReadOnlyLiveDatabase };
