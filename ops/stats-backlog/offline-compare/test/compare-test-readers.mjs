// Test entry only: admits the tests' JavaScript stand-ins for the read-only binding (test/fake-kasumi.cjs,
// test/failing-kasumi.cjs), then runs the comparator's CLI unchanged. The shipped compare.mjs never admits them.
import { main } from '../compare.mjs';
import { admitTestReaders } from '../lib/kasumi.mjs';

admitTestReaders();
main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
  process.stderr.write(`compare: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 2;
});
