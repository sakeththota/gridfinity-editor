// A tiny test harness that runs in a browser tab (open /tests/) and in Node
// (node public/tests/cli.mjs), so the core logic can be tested with no tooling.

const tests = [];

export function test(name, fn) {
  tests.push({ name, fn });
}

function fail(message) {
  throw new Error(message);
}

const show = (value) => JSON.stringify(value);

export const assert = {
  ok(value, message = 'expected a truthy value') {
    if (!value) fail(message);
  },
  equal(actual, expected, message = '') {
    if (actual !== expected) fail(`${message} expected ${show(expected)}, got ${show(actual)}`.trim());
  },
  deepEqual(actual, expected, message = '') {
    if (show(actual) !== show(expected)) fail(`${message} expected ${show(expected)}, got ${show(actual)}`.trim());
  },
};

export async function run() {
  const results = [];
  for (const { name, fn } of tests) {
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error: error.message });
    }
  }
  return results;
}
