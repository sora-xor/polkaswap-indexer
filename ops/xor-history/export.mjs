import { mkdirSync, statfsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { offlineReader } from './reader.mjs';
import { checkPrefix, exportSpan, prefixEnd, spanSize, spanStart } from './spans.mjs';

const [directory, endpoint, startArg, lastArg, strideArg = '1'] = process.argv.slice(2);
const start = Number(startArg), last = Number(lastArg), stride = Number(strideArg);
const url = new URL(endpoint);
if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated loopback archive');
if (startArg !== '--stdin' && (![start, last, stride].every(Number.isSafeInteger) || start < 1 ||
    start !== spanStart(start) || last < start || last > prefixEnd || stride < 1)) throw Error('Invalid export bounds');
mkdirSync(directory, { recursive: true, mode: 0o750 });
const read = offlineReader(endpoint, process.env.XOR_METADATA_URL ?? 'https://mof2.sora.org/archive');
await checkPrefix(read);
async function write(first) {
  const disk = statfsSync(directory);
  if (disk.bavail * disk.bsize < Number(process.env.XOR_EXPORT_RESERVE ?? 21474836480))
    throw Error('Export volume reserve reached');
  const m = await exportSpan(directory, first, read);
  console.log(JSON.stringify({ first, through: m.through, rows: m.rows, sha256: m.sha256 }));
}
if (startArg === '--stdin') {
  for await (const line of createInterface({ input: process.stdin })) {
    if (!/^[1-9][0-9]*$/.test(line)) throw Error('Invalid span start');
    await write(Number(line));
  }
} else {
  for (let first = start; first <= last; first += stride * spanSize) await write(first);
}
