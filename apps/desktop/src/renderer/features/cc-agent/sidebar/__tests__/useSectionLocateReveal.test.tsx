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

  it('keeps judging until the target appears and the section is loaded, then expands once and clears the request', () => {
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
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()).not.toBeNull();
    rerender({ loaded: true, hasTarget: true, shouldExpand: true, onExpand });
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

  it('keeps the session-only request pending while the target is absent after load, then expands when it arrives late', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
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

  it('clears the request once the machine scope resolved and the target row rendered elsewhere', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
    });
    const { rerender } = renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { loaded: false, hasTarget: false, shouldExpand: true, onExpand },
    });
    expect(getPendingProjectFocus()).not.toBeNull();
    rerender({ loaded: true, hasTarget: true, shouldExpand: false, onExpand });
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

  it('keeps a matched working-directory request pending until the section finishes loading', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('/some/project');
    });
    const { rerender } = renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { loaded: false, hasTarget: true, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()?.workingDir).toBe('/some/project');
    rerender({ loaded: true, hasTarget: true, shouldExpand: true, onExpand });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('keeps a matched session locate pending until the section finishes loading', () => {
    const onExpand = vi.fn();
    act(() => {
      requestProjectFocus('', { sessionId: 's1' });
    });
    const { rerender } = renderHook((props: SectionLocateRevealArgs) => useSectionLocateReveal(props), {
      initialProps: { loaded: false, hasTarget: true, shouldExpand: true, onExpand },
    });
    expect(onExpand).not.toHaveBeenCalled();
    expect(getPendingProjectFocus()?.sessionId).toBe('s1');
    rerender({ loaded: true, hasTarget: true, shouldExpand: true, onExpand });
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(getPendingProjectFocus()).toBeNull();
  });

  describe('real section order: main effects run before pinned, only the owner consumes', () => {
    const mountBoth = (main: SectionLocateRevealArgs, pinned: SectionLocateRevealArgs) => {
      renderHook(({ mainProps, pinnedProps }: { mainProps: SectionLocateRevealArgs; pinnedProps: SectionLocateRevealArgs }) => {
        useSectionLocateReveal(mainProps);
        useSectionLocateReveal(pinnedProps);
      }, { initialProps: { mainProps: main, pinnedProps: pinned } });
    };

    it('a pinned target is consumed by the pinned section, not dropped by the earlier main consume', () => {
      consumePendingProjectFocus();
      const mainExpand = vi.fn();
      const pinnedExpand = vi.fn();
      act(() => { requestProjectFocus('', { sessionId: 's1' }); });
      mountBoth(
        { loaded: true, hasTarget: false, shouldExpand: true, onExpand: mainExpand },
        { loaded: true, hasTarget: true, shouldExpand: true, onExpand: pinnedExpand },
      );
      expect(mainExpand).not.toHaveBeenCalled();
      expect(pinnedExpand).toHaveBeenCalledTimes(1);
      expect(getPendingProjectFocus()).toBeNull();
    });

    it('a main target is consumed by the main section and a late pinned render never re-fires', () => {
      consumePendingProjectFocus();
      const mainExpand = vi.fn();
      const pinnedExpand = vi.fn();
      act(() => { requestProjectFocus('', { sessionId: 's1' }); });
      mountBoth(
        { loaded: true, hasTarget: true, shouldExpand: true, onExpand: mainExpand },
        { loaded: true, hasTarget: false, shouldExpand: true, onExpand: pinnedExpand },
      );
      expect(mainExpand).toHaveBeenCalledTimes(1);
      expect(pinnedExpand).not.toHaveBeenCalled();
      expect(getPendingProjectFocus()).toBeNull();
    });

    it('an absent target stays pending in both sections until it arrives late in the main list', () => {
      consumePendingProjectFocus();
      const mainExpand = vi.fn();
      const pinnedExpand = vi.fn();
      act(() => { requestProjectFocus('', { sessionId: 's1' }); });
      const { rerender } = renderHook(({ mainProps, pinnedProps }: { mainProps: SectionLocateRevealArgs; pinnedProps: SectionLocateRevealArgs }) => {
        useSectionLocateReveal(mainProps);
        useSectionLocateReveal(pinnedProps);
      }, {
        initialProps: {
          mainProps: { loaded: false, hasTarget: false, shouldExpand: true, onExpand: mainExpand },
          pinnedProps: { loaded: false, hasTarget: false, shouldExpand: true, onExpand: pinnedExpand },
        },
      });
      expect(getPendingProjectFocus()).not.toBeNull();
      rerender({
        mainProps: { loaded: true, hasTarget: false, shouldExpand: true, onExpand: mainExpand },
        pinnedProps: { loaded: true, hasTarget: false, shouldExpand: true, onExpand: pinnedExpand },
      });
      expect(mainExpand).not.toHaveBeenCalled();
      expect(pinnedExpand).not.toHaveBeenCalled();
      expect(getPendingProjectFocus()).not.toBeNull();
      rerender({
        mainProps: { loaded: true, hasTarget: true, shouldExpand: true, onExpand: mainExpand },
        pinnedProps: { loaded: true, hasTarget: false, shouldExpand: true, onExpand: pinnedExpand },
      });
      expect(mainExpand).toHaveBeenCalledTimes(1);
      expect(pinnedExpand).not.toHaveBeenCalled();
      expect(getPendingProjectFocus()).toBeNull();
    });

    it('keeps a working-directory request pending while the machine scope resolves, in both sections', () => {
      consumePendingProjectFocus();
      const mainExpand = vi.fn();
      const pinnedExpand = vi.fn();
      act(() => { requestProjectFocus('/some/project'); });
      mountBoth(
        { loaded: true, hasTarget: false, shouldExpand: true, onExpand: mainExpand },
        { loaded: true, hasTarget: false, shouldExpand: true, onExpand: pinnedExpand },
      );
      expect(mainExpand).not.toHaveBeenCalled();
      expect(pinnedExpand).not.toHaveBeenCalled();
      expect(getPendingProjectFocus()).not.toBeNull();
    });
  });
});
