// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useStableCallback } from '../useStableCallback';

describe('useStableCallback', () => {
  it('keeps a stable function identity while always invoking the latest closure', () => {
    const { result, rerender } = renderHook(
      ({ multiplier }) => useStableCallback((value: number) => value * multiplier),
      { initialProps: { multiplier: 2 } },
    );

    const firstRef = result.current;
    expect(firstRef(5)).toBe(10);

    rerender({ multiplier: 7 });
    expect(result.current).toBe(firstRef);
    expect(result.current(5)).toBe(35);
    expect(firstRef(3)).toBe(21);
  });

  it('forwards multiple arguments and async return values', async () => {
    const { result, rerender } = renderHook(
      ({ suffix }) =>
        useStableCallback(async (prefix: string, count: number) => `${prefix}:${count}:${suffix}`),
      { initialProps: { suffix: 'v1' } },
    );

    const stable = result.current;
    await expect(stable('item', 1)).resolves.toBe('item:1:v1');

    rerender({ suffix: 'v2' });
    expect(result.current).toBe(stable);
    await expect(stable('item', 2)).resolves.toBe('item:2:v2');
  });
});
