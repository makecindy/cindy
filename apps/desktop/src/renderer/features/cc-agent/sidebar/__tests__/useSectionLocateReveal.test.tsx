// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumePendingProjectFocus,
  getPendingProjectFocus,
  requestProjectFocus,
} from '@/state/pendingProjectFocus';
import { useSectionLocateReveal, type SectionLocateRevealArgs } from '../useSectionLocateReveal';

describe('useSectionLocateReveal', () => {
  beforeEach(() => {
    consumePendingProjectFocus();
  });

  it('keeps judging until the target appears, then expands once and clears the request', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
    });
    const { rerender } = renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { hasTarget: false, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).not.toBeNull();
    rerender({ hasTarget: true, shouldExpand: true, onExpand });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('expands immediately when the target is already present', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
    });
    renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { hasTarget: true, shouldExpand: true, onExpand },
    });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('records without expanding when shouldExpand is false, and still clears the request', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
    });
    renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { hasTarget: true, shouldExpand: false, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('does nothing without a pending request', () => {
    const onExpand = vi.fn();
    renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { hasTarget: true, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });
});
