// Run the core tests from a terminal:  node public/tests/cli.mjs
// (They also run in a browser at /tests/ while the server is up.)

import { run } from './harness.js';
import './core.test.js';

// `print` covers bare JavaScript shells that have no console (e.g. macOS's jsc).
const say = typeof console !== 'undefined' ? (line) => console.log(line) : print;

const results = await run();
for (const result of results) {
  say(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? '' : `\n      ${result.error}`}`);
}
const failed = results.filter((result) => !result.ok).length;
say(failed ? `\n${failed} of ${results.length} tests failed` : `\nAll ${results.length} tests passed`);
if (failed && typeof process !== 'undefined') process.exitCode = 1;
