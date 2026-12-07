import { describe, expect, it, vi } from 'vitest';
import { GhostResultCache } from '../ghost/result-cache.js';

const unavailable = { ok: false, errorCode: 'RESULT_UNAVAILABLE' };
const authority = { session: 'one', scope: 'instance-1:workdir:owner', plugin: 'p1', current: () => true };
const text = '😀'.repeat(6000);
function idOf(value: unknown) {
  expect(value).toHaveProperty('id', expect.any(String));
  return (value as { id: string }).id;
}

describe('retained model results', () => {
  it('passes through small, unsuccessful and file-delivery results including nested receipts', () => {
    const cache = new GhostResultCache();
    for (const key of ['saved_to', 'out_file', 'savedPath', 'file_path']) {
      for (const path of ['relative.md', '../out.txt', '/absolute.txt', 'C:/out.txt', './nested/out']) {
        const receipt = { [key]: path };
        for (const value of [{ ...receipt, text }, { result: { data: receipt }, text }, { rows: [receipt], text }]) {
          expect(cache.retain(value, authority)).toBe(value);
        }
      }
    }
    for (const value of ['a'.repeat(16382), { message: 'done' }, { text, data: { ok: false } }, { text, xdt_card_id: 'card' }, { text, attachments: [] }]) {
      expect(cache.retain(value, authority)).toBe(value);
    }
  });

  it('pages dense nested records by original index and finds a literal from the root', () => {
    const cache = new GhostResultCache();
    const rows = Array.from({ length: 777 }, (_, index) => ({ code: 'record-' + index, score: index }));
    const preview = cache.retain({ data: { rows }, summary: 'a summary needle', small: ['before', 'small needle'] }, authority);
    const id = idOf(preview);
    expect(preview).toMatchObject({ mode: 'paged', count: 777, pageCount: 13, path: '/data/rows', fields: { code: ['string'], score: ['number'] }, samples: [{ index: 0 }, { index: 776 }] });
    expect(preview).toMatchObject({ siblings: [{ path: '/summary' }, { path: '/small', count: 2 }] });
    expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(12288);
    expect(cache.read({ id, q: 'summary needle' }, authority.scope)).toMatchObject({ path: '/summary', text: 'summary needle' });
    expect(cache.read({ id, q: 'small needle' }, authority.scope)).toMatchObject({ path: '/small', items: ['small needle'] });
    for (const path of [undefined, '/summary', '/small']) {
      expect(cache.read({ id, path, q: 'absent' }, authority.scope)).toMatchObject({ ok: true, matched: false, nextOffset: null });
    }
    expect(cache.read({ id, q: 'absent' }, 'other-session')).toEqual(unavailable);
    expect(cache.read({ id, path: '/missing', q: 'absent' }, authority.scope)).toEqual(unavailable);
    const result = cache.read({ id, q: 'record-700' }, authority.scope);
    expect(result).toMatchObject({ offset: 700, nextOffset: 760, items: rows.slice(700, 760) });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(12288);
  });

  it('indexes Markdown sections in UTF-16 units and preserves Unicode across pages', () => {
    const cache = new GhostResultCache();
    const doc = '# Intro\nhello\n' + text + '\n## End\nneedle\nlast line';
    const result = cache.retain(doc, authority);
    const id = idOf(result);
    expect(result).toMatchObject({ mode: 'text', tail: expect.stringContaining('last line'), toc: [{ title: 'Intro', offset: 0, chars: doc.indexOf('## End') }, { title: 'End', offset: doc.indexOf('## End') }] });
    expect(cache.read({ id, q: 'needle' }, authority.scope)).toMatchObject({ offset: doc.indexOf('needle'), text: 'needle\nlast line' });
    let offset: number | null = 0, restored = '';
    while (offset !== null) {
      const page = cache.read({ id, offset }, authority.scope) as { text: string; nextOffset: number | null };
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(12288);
      expect(page.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
      restored += page.text; offset = page.nextOffset;
    }
    expect(restored).toBe(doc);
  });

  it('preserves four delivered handles, denies other instances and retires expired authority', async () => {
    vi.useFakeTimers();
    try {
      const cache = new GhostResultCache();
      let current = true;
      const results = await Promise.all(Array.from({ length: 5 }, async () => cache.retain(text, { ...authority, current: () => current })));
      expect(results[4]).toBe(text);
      const id = idOf(results[0]);
      for (const scope of ['other-session', 'recreated', 'new-owner', 'new-workdir']) expect(cache.read({ id }, scope)).toEqual(unavailable);
      expect(cache.read({ id }, authority.scope)).toHaveProperty('text');
      current = false;
      expect(cache.read({ id }, authority.scope)).toEqual(unavailable);
      current = true;
      expect(cache.read({ id }, authority.scope)).toEqual(unavailable);
      vi.advanceTimersByTime(300000);
      expect(cache.read({ id: idOf(results[1]) }, authority.scope)).toEqual(unavailable);
    } finally { vi.useRealTimers(); }
  });

  it('backs off at the per-result, session and process byte ceilings without evicting originals', () => {
    const cache = new GhostResultCache();
    const full = 'a'.repeat(262142);
    const first = cache.retain(full, authority);
    expect(cache.retain(full + 'a', authority)).toBe(full + 'a');
    idOf(cache.retain(full, authority));
    expect(cache.retain(full, { ...authority, plugin: 'p2' })).toBe(full);
    for (let index = 2; index < 32; index++) idOf(cache.retain(full, { ...authority, session: String(index), scope: String(index) }));
    expect(cache.retain(full, { ...authority, session: 'overflow' })).toBe(full);
    expect(cache.read({ id: idOf(first) }, authority.scope)).toHaveProperty('text');
  });
});
