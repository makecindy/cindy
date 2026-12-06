import { expect, it } from 'vitest';
import { BrowserResultCache } from './result-cache.js';

const source = { targetId: 'tab' };
const head = 'a'.repeat(1199);
const tail = 'z'.repeat(1199);
const text = head + '😀' + 'middle'.repeat(400) + '😀' + tail;

it('passes through short, unsuccessful and oversized pages without a preview', () => {
  const cache = new BrowserResultCache();
  for (const page of [{ ok: true, text: text.slice(0, 4096) }, { ok: false, text }, { ok: true, text: 'x'.repeat(2_000_000) }]) {
    expect(cache.previewRead(page, source)).toBe(page);
    const snapshot = { ok: page.ok, action: 'snapshot', data: { snapshot: page.text } };
    expect(cache.digest(snapshot, source)).toBe(snapshot);
  }
});

it('keeps character boundaries and resolves omitted JSON only within the original live session', () => {
  const cache = new BrowserResultCache();
  const page = { ok: true, text, loginWall: { detected: true } };
  const preview = cache.previewRead(page, source);
  const serialized = JSON.stringify(preview);
  expect(preview).toMatchObject({ text: head, truncated: true, nextOffset: head.length,
    windowTail: { offset: text.length - tail.length, text: tail }, loginWall: page.loginWall });
  const { id } = preview.fullResult as { id: string };
  expect(cache.source(id)).toEqual(source);
  expect(cache.read(id, JSON.stringify(page).indexOf('middle'), 6).text).toBe('middle');
  expect(new BrowserResultCache().read(id, 0, 1).ok).toBe(false);
  cache.clear();
  expect(cache.read(id, 0, 1).ok).toBe(false);
  expect(JSON.stringify(preview)).toBe(serialized);
});

it.each([16_384, 16_385])('retains a readable snapshot at serialized length %i', (size) => {
  const cache = new BrowserResultCache();
  const value = { ok: true, action: 'snapshot', data: { snapshot: text, padding: '' } };
  value.data.padding = 'x'.repeat(size - JSON.stringify(value).length);
  const result = cache.digest(value, source);
  expect(result).toMatchObject({ truncated: true, snapshotPreview: { tail, chars: text.length } });
  if (size === 16_384) expect(result.data).toMatchObject({ snapshot: head, truncated: true, padding: value.data.padding });
  else expect(result).toMatchObject({ snapshotPreview: { head }, summary: expect.anything() });
  const { id } = result.fullResult as { id: string };
  expect(cache.read(id, 0, size).text).toBe(JSON.stringify(value));
});
