import { describe, expect, it, vi } from 'vitest';

import { createScopedTtlCache } from '../authSnapshotCache';

describe('createScopedTtlCache', () => {
  it('reuses cached values within TTL without repeating the loader', () => {
    let clock = 100;
    const cache = createScopedTtlCache<boolean>(2_000, () => clock);
    const load = vi.fn(() => true);

    expect(cache.read('scope-a', load)).toBe(true);
    clock += 1_500;
    expect(cache.read('scope-a', load)).toBe(true);
    expect(load).toHaveBeenCalledTimes(1);

    clock += 500;
    expect(cache.read('scope-a', load)).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reloads immediately when scope key changes or cache is invalidated', () => {
    let clock = 100;
    const cache = createScopedTtlCache<boolean>(2_000, () => clock);
    const load = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false).mockReturnValueOnce(true);

    expect(cache.read('profile-1\0gen-1', load)).toBe(true);
    expect(cache.read('profile-1\0gen-2', load)).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);

    cache.invalidate();
    expect(cache.read('profile-1\0gen-2', load)).toBe(true);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('propagates non-throwing fallback false from loader without breaking snapshots', () => {
    const cache = createScopedTtlCache<boolean>(2_000, () => 10);
    const readSafely = vi.fn(() => {
      try {
        throw new Error('DIRECTORY');
      } catch {
        return false;
      }
    });

    expect(cache.read('attached-profile\0scope-1\0gen-1', readSafely)).toBe(false);
    expect(cache.read('attached-profile\0scope-1\0gen-1', readSafely)).toBe(false);
    expect(readSafely).toHaveBeenCalledTimes(1);
  });
});
