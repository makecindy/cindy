import assert from 'node:assert/strict';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';
import { completeSnapshot, navigationRef } from '../browser-live-snapshot.mjs';

const { BrowserResultCache } = await tsImport('../../packages/lizi-mcps/src/browser/result-cache.ts', import.meta.url);

const step = { role: 'link', name: 'Next', href: '/next' };
const link = '- link Next [ref=e1]\n  - /url: /next';
const snapshot = (middle, refs) => ({ ok: true, action: 'snapshot', data: {
  snapshot: ['x'.repeat(6300), middle, 'y'.repeat(6300)].join('\n'), refs,
} });

test('matches a middle href only after reading every chunk; a duplicate still blocks navigation', async () => {
  const cache = new BrowserResultCache();
  for (const duplicate of [false, true]) {
    const value = snapshot(duplicate ? link + '\n' + link.replace('e1', 'e2') : link, duplicate ? { e1: step, e2: step } : { e1: step });
    const preview = cache.digest(value);
    assert.throws(() => navigationRef(preview, step), /不唯一或缺失/);
    const offsets = [];
    const original = await completeSnapshot(preview, ({ action, resultId, offset, maxChars }) => {
      assert.equal(action, 'readResult');
      offsets.push(offset);
      return cache.read(resultId, offset, maxChars);
    });
    assert.deepEqual(offsets, [0, 12000]);
    assert.deepEqual(original, value);
    if (duplicate) assert.throws(() => navigationRef(original, step), /不唯一或缺失/);
    else assert.equal(navigationRef(original, step), 'e1');
  }
});

test('never substitutes the preview when a chunk is incomplete or the handle has expired', async () => {
  const cache = new BrowserResultCache();
  const value = snapshot(link, { e1: step });
  assert.equal(await completeSnapshot(value, assert.fail), value);
  const preview = cache.digest(value);
  await assert.rejects(completeSnapshot(preview, ({ resultId, offset, maxChars }) => ({
    ...cache.read(resultId, offset, maxChars), nextOffset: null,
  })), /分段不完整/);
  cache.clear();
  await assert.rejects(completeSnapshot(preview, ({ resultId, offset, maxChars }) => cache.read(resultId, offset, maxChars)), /分段不完整/);
});
