// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
  requestMainListSectionExpand,
  useMainListExpandNonce,
} from '@/state/pendingProjectFocus';

describe('main list section expand signal', () => {
  it('increments the nonce on each request so mounted sections can react', () => {
    const { result } = renderHook(() => useMainListExpandNonce());
    const initial = result.current;
    act(() => {
      requestMainListSectionExpand();
    });
    expect(result.current).toBe(initial + 1);
    act(() => {
      requestMainListSectionExpand();
    });
    expect(result.current).toBe(initial + 2);
  });
});
