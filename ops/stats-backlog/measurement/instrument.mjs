// Timing-only instrumentation, loaded with `node --import` before dist/src/combined.js.
//
// It wraps ChainIndexer prototype methods of the UNMODIFIED release build with timers. Wrappers
// call the original with the same receiver and arguments and return its result; nothing in the
// release's logic, inputs or outputs changes. Events go to REHEARSAL_EVENTS (JSONL).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const release = fs.realpathSync(process.env.REHEARSAL_RELEASE);
const out = fs.openSync(process.env.REHEARSAL_EVENTS, 'a');
const emit = (row) => fs.writeSync(out, `${JSON.stringify({ t: Date.now(), ...row })}\n`);
const { ChainIndexer } = await import(pathToFileURL(path.join(release, 'dist/src/worker/chain.js')).href);
const proto = ChainIndexer.prototype;

let rebuildRows = null;
const wrap = (name, describe) => {
  const original = proto[name];
  if (typeof original !== 'function') { emit({ ev: 'absent', name }); return; }
  proto[name] = function wrapped(...args) {
    const started = performance.now();
    const done = (ok, error) => emit({ ev: name, ms: Math.round((performance.now() - started) * 1000) / 1000, ok,
      ...(describe ? describe.call(this, args) : {}), ...(error ? { error: String(error?.message ?? error).slice(0, 300) } : {}) });
    let result;
    try { result = original.apply(this, args); } catch (error) { done(false, error); throw error; }
    if (result && typeof result.then === 'function') {
      return result.then((value) => { done(true); return value; }, (error) => { done(false, error); throw error; });
    }
    done(true);
    return result;
  };
};

// Rows fed to the rolling windows while a rebuild is running (the rebuild's scan size).
{
  const original = proto.networkBackfillBlockFromSnapshot;
  proto.networkBackfillBlockFromSnapshot = function counted(...args) {
    if (rebuildRows !== null) rebuildRows += 1;
    return original.apply(this, args);
  };
  const rebuild = proto.initializeNetworkBackfillWindows;
  proto.initializeNetworkBackfillWindows = async function timed(...args) {
    const started = performance.now();
    rebuildRows = 0;
    try {
      const windows = await rebuild.apply(this, args);
      emit({ ev: 'initializeNetworkBackfillWindows', ms: Math.round((performance.now() - started) * 1000) / 1000, ok: true,
        lastIndexed: args[0], rowsScanned: rebuildRows, retained: windows.map((w) => ({ type: w.type, blocks: w.blocks.length - w.windowStart })) });
      return windows;
    } catch (error) {
      emit({ ev: 'initializeNetworkBackfillWindows', ms: performance.now() - started, ok: false, error: String(error?.message ?? error) });
      throw error;
    } finally { rebuildRows = null; }
  };
}

const height = (fetched) => { try { return fetched.signedBlock.block.header.number.toNumber(); } catch { return null; } };
wrap('indexFetchedBlock', (args) => ({ block: height(args[0]), refresh: args[1]?.refreshDerivedState ?? true,
  windows: Boolean(args[1]?.networkAggregateWindows), flush: Boolean(args[1]?.flushNetworkAggregates),
  extrinsics: (() => { try { return args[0].signedBlock.block.extrinsics.length; } catch { return null; } })(),
  events: (() => { try { return args[0].events.length; } catch { return null; } })() }));
wrap('fetchBlockByNumber', (args) => ({ block: args[0] }));
wrap('refreshDerivedState', (args) => ({ block: args[0], snapshots: args[2], force: args[3] }));
wrap('refreshDerivedStateInternal', (args) => ({ block: args[1], snapshots: args[3] }));
wrap('buildAnalytics', (args) => ({ block: args[5] }));
wrap('runStartupMaintenance', (args) => ({ block: args[0] }));
wrap('backfill');
wrap('drainStatsBacklog', (args) => ({ first: args[0] }));
wrap('refreshAfterStatsBacklog');
wrap('loadHistoricalValuationBaseline', (args) => ({ block: args[0], reason: args[1] ?? 'baseline' }));
wrap('prepareAssetHourlyCloseDocuments', (args) => ({ block: (() => { try { return args[0].block.header.number.toNumber(); } catch { return null; } })() }));
wrap('subscribeFinalizedHeads');
{
  // Only drains that do work are interesting; record each with its start state.
  const original = proto.drainFinalizedHeads;
  proto.drainFinalizedHeads = async function timed(...args) {
    const started = performance.now();
    const pending = this.pendingFinalizedBlock;
    const busy = this.finalizedHeadDrainRunning;
    try { return await original.apply(this, args); } finally {
      const ms = performance.now() - started;
      if (!busy && ms > 1) emit({ ev: 'drainFinalizedHeads', ms: Math.round(ms * 1000) / 1000, pendingAtStart: pending, pendingAtEnd: this.pendingFinalizedBlock });
    }
  };
}

let peakRss = 0;
const sample = () => { const rss = process.memoryUsage.rss(); if (rss > peakRss) peakRss = rss; return rss; };
const sampler = setInterval(() => emit({ ev: 'rss', rss: sample(), heapUsed: process.memoryUsage().heapUsed }), 1_000);
sampler.unref();
process.on('exit', () => {
  sample();
  const usage = process.resourceUsage();
  emit({ ev: 'exit', sampledPeakRssBytes: peakRss, maxRssKilobytes: usage.maxRSS, userCpuMs: usage.userCPUTime / 1000, systemCpuMs: usage.systemCPUTime / 1000 });
});
emit({ ev: 'instrumented', release, pid: process.pid, node: process.version });
