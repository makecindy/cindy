import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SHARP_CACHE_OPTIONS,
  SHARP_MAX_CONCURRENCY,
  configureSharp,
  getSharp,
  resolveSharpConcurrency,
  setSharpForTest,
  setSharpLoaderForTest,
  type SharpModule,
} from '../lazySharp';

afterEach(() => {
  setSharpForTest(null);
  setSharpLoaderForTest(null);
});

describe('lazySharp', () => {
  it('caps sharp concurrency across CPU counts without exceeding the ceiling', () => {
    expect(resolveSharpConcurrency(1)).toBe(1);
    expect(resolveSharpConcurrency(2)).toBe(1);
    expect(resolveSharpConcurrency(3)).toBe(1);
    expect(resolveSharpConcurrency(4)).toBe(2);
    expect(resolveSharpConcurrency(6)).toBe(3);
    expect(resolveSharpConcurrency(8)).toBe(SHARP_MAX_CONCURRENCY);
    expect(resolveSharpConcurrency(16)).toBe(SHARP_MAX_CONCURRENCY);
    expect(resolveSharpConcurrency(20)).toBe(SHARP_MAX_CONCURRENCY);
    expect(resolveSharpConcurrency(0)).toBe(1);
    expect(resolveSharpConcurrency(Number.NaN)).toBe(1);
  });

  it('configures concurrency and cache once on first load and stays idempotent', () => {
    const concurrency = vi.fn();
    const cache = vi.fn();
    const mockSharp = Object.assign(vi.fn(), {
      concurrency,
      cache,
    }) as unknown as SharpModule;
    const loader = vi.fn(() => mockSharp);
    setSharpLoaderForTest(loader);

    const first = getSharp();
    const second = getSharp();

    expect(first).toBe(mockSharp);
    expect(second).toBe(mockSharp);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(concurrency).toHaveBeenCalledTimes(1);
    expect(concurrency).toHaveBeenCalledWith(resolveSharpConcurrency());
    expect(cache).toHaveBeenCalledTimes(1);
    expect(cache).toHaveBeenCalledWith(SHARP_CACHE_OPTIONS);
  });

  it('tolerates minimal test mocks without concurrency or cache helpers', () => {
    const minimalMock = vi.fn() as unknown as SharpModule;
    setSharpLoaderForTest(() => minimalMock);

    expect(() => configureSharp(minimalMock, 20)).not.toThrow();
    expect(getSharp()).toBe(minimalMock);
  });

  it('prefers setSharpForTest override without mutating or invoking the underlying loader', () => {
    const loader = vi.fn();
    setSharpLoaderForTest(loader as unknown as () => SharpModule);
    const override = vi.fn() as unknown as SharpModule;
    setSharpForTest(override);

    expect(getSharp()).toBe(override);
    expect(loader).not.toHaveBeenCalled();
  });

  it('applies bounded concurrency and cache limits to the real sharp module', () => {
    const sharp = getSharp();
    expect(sharp.concurrency()).toBe(resolveSharpConcurrency());
    const cache = sharp.cache();
    expect(cache.memory.max).toBe(SHARP_CACHE_OPTIONS.memory);
    expect(cache.files.max).toBe(SHARP_CACHE_OPTIONS.files);
    expect(cache.items.max).toBe(SHARP_CACHE_OPTIONS.items);
  });
});
