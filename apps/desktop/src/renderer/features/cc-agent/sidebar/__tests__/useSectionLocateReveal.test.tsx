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
      initialProps: { loaded: false, hasTarget: false, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).not.toBeNull();
    rerender({ loaded: false, hasTarget: true, shouldExpand: true, onExpand });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('expands immediately when the target is already present', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
    });
    renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { loaded: true, hasTarget: true, shouldExpand: true, onExpand },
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
      initialProps: { loaded: true, hasTarget: true, shouldExpand: false, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('does nothing without a pending request', () => {
    const onExpand = vi.fn();
    renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { loaded: true, hasTarget: true, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('clears the request without expanding when loaded and the target is still absent, and never expands later', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
    });
    const { rerender } = renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { loaded: true, hasTarget: false, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
    rerender({ loaded: true, hasTarget: true, shouldExpand: true, onExpand });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('keeps a working-directory request pending while the target is absent, then expands when it appears', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('/some/project');
    });
    const { rerender } = renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { loaded: true, hasTarget: false, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).not.toBeNull();
    rerender({ loaded: true, hasTarget: true, shouldExpand: true, onExpand });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(getPendingProjectFocus()).toBeNull();
  });
});
