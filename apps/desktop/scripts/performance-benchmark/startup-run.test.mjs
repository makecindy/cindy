import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStartupOptions } from './startup-run.mjs';

test('requires a new output destination and an anonymous hardware label', () => {
  assert.throws(() => parseStartupOptions([]), /hardware-id/);
  assert.throws(() => parseStartupOptions(['--hardware-id', 'user@example.com', '--out', 'x']), /hardware-id/);
  assert.throws(() => parseStartupOptions(['--hardware-id', 'test', '--out', 'x', '--out', 'y']), /Invalid/);
  assert.throws(() => parseStartupOptions(['--hardware-id', 'test', '--out', 'x', '--runs', '0']), /runs/);
  assert.throws(() => parseStartupOptions(['--hardware-id', 'test', '--out', 'x', '--warmups', '11']), /warmups/);
  assert.equal(parseStartupOptions(['--hardware-id', 'test', '--out', 'x']).runs, 3);
});
