import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { flushMainLogSync, initLogger } from '../../../desktop/src/main/logger.js';
import { throwGuestReviewError } from './deviceGitReviewCore.js';

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-guest-review-logs-'));
initLogger({ logDir, level: 'warn', isPackaged: true, version: 'host-guest-review-test' });
process.once('exit', () => fs.rmSync(logDir, { recursive: true, force: true }));

test('repeated guest failures log one coded line without the raw text, and cancelled reads log nothing', () => {
  const failures = () => {
    flushMainLogSync({ enterSyncMode: true });
    return fs.readdirSync(logDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8')).join('')
      .split('\n').filter(line => line.includes('guest review failed'));
  };
  const expected = { code: 'STALE_DIFF', message: '[STALE_DIFF] Git review could not be read' };
  const before = failures();
  const fail = (signal: AbortSignal) =>
    assert.throws(() => throwGuestReviewError(new Error('[STALE_DIFF] raw-text-marker'), signal), expected);
  fail(AbortSignal.abort());
  assert.deepEqual(failures(), before);
  for (let i = 0; i < 3; i++) fail(new AbortController().signal);
  const logged = failures();
  assert.ok(logged.length > 0);
  assert.ok(logged.length - before.length <= 1);
  for (const line of logged) {
    assert.match(line, /guest review failed \{ code: '[A-Z_]+' \}/);
    assert.equal(line.includes('raw-text-marker'), false);
  }
});
