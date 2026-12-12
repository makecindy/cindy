import { describe, expect, it } from 'vitest';

import { createPaletteDiscoveryReuse } from '../paletteDiscoveryReuse.js';

describe('palette discovery reuse', () => {
  it('serves a finished listing inside the window and asks again after it', () => {
    let now = 1_000;
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000, now: () => now });
    expect(reuse.read('k')).toBeUndefined();
    reuse.write('k', 'first', reuse.generation());
    now += 29_999;
    expect(reuse.read('k')).toBe('first');
    now += 1;
    expect(reuse.read('k')).toBeUndefined();
  });

  it('keeps separate contexts apart and evicts the least recently used entry', () => {
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000, maxEntries: 2 });
    reuse.write('a', 'A', reuse.generation());
    reuse.write('b', 'B', reuse.generation());
    expect(reuse.read('a')).toBe('A');
    reuse.write('c', 'C', reuse.generation());
    expect(reuse.read('b')).toBeUndefined();
    expect(reuse.read('a')).toBe('A');
    expect(reuse.read('c')).toBe('C');
  });

  it('never serves one data owner the entry cached for another', () => {
    let owner = 'owner-a';
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000, scope: () => owner });
    reuse.write('k', 'from-a', reuse.generation());
    expect(reuse.read('k')).toBe('from-a');
    owner = 'owner-b';
    expect(reuse.read('k')).toBeUndefined();
    owner = 'owner-a';
    expect(reuse.read('k')).toBe('from-a');
  });

  it('drops the result of a scan that started before the snapshot was cleared', () => {
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000 });
    const beforeClear = reuse.generation();
    reuse.write('k', 'fresh', reuse.generation());
    reuse.clear();
    reuse.write('k', 'stale', beforeClear);
    expect(reuse.read('k')).toBeUndefined();
    reuse.write('k', 'fresh-again', reuse.generation());
    expect(reuse.read('k')).toBe('fresh-again');
  });

  it('lets a later-started scan win over an earlier-started one inside one generation', () => {
    let now = 1_000;
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000, now: () => now });
    const earlierScan = reuse.generation();
    now += 5;
    const laterScan = reuse.generation();
    now += 5;
    reuse.write('k', 'new', laterScan);
    expect(reuse.read('k')).toBe('new');
    now += 10_000;
    reuse.write('k', 'stale', earlierScan);
    now += 14_000;
    expect(reuse.read('k')).toBe('new');
    now += 6_000;
    expect(reuse.read('k')).toBeUndefined();
  });

  it('counts the reuse window from when the scan started, not when it finished', () => {
    let now = 1_000;
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000, now: () => now });
    const stamp = reuse.generation();
    now += 8_000;
    reuse.write('k', 'slow', stamp);
    now += 22_000;
    expect(reuse.read('k')).toBeUndefined();
  });

  it('honors a shorter per-entry window without touching the default', () => {
    let now = 1_000;
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000, now: () => now });
    reuse.write('capped', 'warm', reuse.generation(), { ttlMs: 10_000 });
    reuse.write('full', 'fresh', reuse.generation());
    now += 10_000;
    expect(reuse.read('capped')).toBeUndefined();
    expect(reuse.read('full')).toBe('fresh');
  });

  it('never lets a per-entry window extend past the store default', () => {
    let now = 1_000;
    const reuse = createPaletteDiscoveryReuse<string>({ ttlMs: 30_000, now: () => now });
    reuse.write('k', 'v', reuse.generation(), { ttlMs: 60_000 });
    now += 30_000;
    expect(reuse.read('k')).toBeUndefined();
  });
});
