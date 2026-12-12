// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useSessionScopedTreeWidth,
  TREE_DEFAULT_WIDTH,
  TREE_MIN_WIDTH,
} from '../useSessionScopedTreeWidth';
import {
  RSB_TREE_WIDTH_KEY_PREFIX,
  RSB_TREE_WIDTH_LAST_KEY,
  cleanupSessionLayoutPrefs,
} from '@/lib/sessionLayoutPrefs';

const TREE_MAX_DYN = 500;

function kSession(sid: string): string {
  return `${RSB_TREE_WIDTH_KEY_PREFIX}${sid}`;
}

class MemLocalStorage {
  private store = new Map<string, string>();
  getItem(k: string): string | null {
    return this.store.has(k) ? (this.store.get(k) as string) : null;
  }
  setItem(k: string, v: string): void {
    this.store.set(k, v);
  }
  removeItem(k: string): void {
    this.store.delete(k);
  }
  clear(): void {
    this.store.clear();
  }
}

let memStorage: MemLocalStorage;

beforeEach(() => {
  memStorage = new MemLocalStorage();
  vi.stubGlobal('localStorage', memStorage);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useSessionScopedTreeWidth per-session persistence', () => {
  it('fresh session with no keys uses TREE_DEFAULT_WIDTH', () => {
    const { result } = renderHook(() =>
      useSessionScopedTreeWidth({ sessionId: 'A', dynamicTreeMax: TREE_MAX_DYN }),
    );
    expect(result.current.width).toBe(TREE_DEFAULT_WIDTH);
  });

  it('per-session key takes precedence over :last fallback', () => {
    localStorage.setItem(kSession('A'), '260');
    localStorage.setItem(RSB_TREE_WIDTH_LAST_KEY, '300');
    const { result } = renderHook(() =>
      useSessionScopedTreeWidth({ sessionId: 'A', dynamicTreeMax: TREE_MAX_DYN }),
    );
    expect(result.current.width).toBe(260);
  });

  it('falls back to :last when per-session missing, and materializes it via setWidth effect', () => {
    localStorage.setItem(RSB_TREE_WIDTH_LAST_KEY, '300');
    const { result } = renderHook(() =>
      useSessionScopedTreeWidth({ sessionId: 'B', dynamicTreeMax: TREE_MAX_DYN }),
    );
    expect(result.current.width).toBe(300);
    expect(localStorage.getItem(kSession('B'))).toBe('300');
  });

  it('switching sessionId re-reads storage', () => {
    localStorage.setItem(kSession('A'), '180');
    localStorage.setItem(kSession('B'), '320');
    const { result, rerender } = renderHook(
      ({ sid }: { sid: string }) =>
        useSessionScopedTreeWidth({ sessionId: sid, dynamicTreeMax: TREE_MAX_DYN }),
      { initialProps: { sid: 'A' } },
    );
    expect(result.current.width).toBe(180);
    rerender({ sid: 'B' });
    expect(result.current.width).toBe(320);
    rerender({ sid: 'A' });
    expect(result.current.width).toBe(180);
  });

  it('setWidth mirrors to :last', () => {
    const { result } = renderHook(() =>
      useSessionScopedTreeWidth({ sessionId: 'A', dynamicTreeMax: TREE_MAX_DYN }),
    );
    act(() => {
      result.current.setWidth(260);
    });
    expect(localStorage.getItem(kSession('A'))).toBe('260');
    expect(localStorage.getItem(RSB_TREE_WIDTH_LAST_KEY)).toBe('260');
  });

  it('resetWidth clears per-session and writes default to :last', () => {
    localStorage.setItem(kSession('A'), '260');
    localStorage.setItem(RSB_TREE_WIDTH_LAST_KEY, '260');
    const { result } = renderHook(() =>
      useSessionScopedTreeWidth({ sessionId: 'A', dynamicTreeMax: TREE_MAX_DYN }),
    );
    act(() => {
      result.current.resetWidth();
    });
    expect(localStorage.getItem(kSession('A'))).toBeNull();
    expect(localStorage.getItem(RSB_TREE_WIDTH_LAST_KEY)).toBe(String(TREE_DEFAULT_WIDTH));
    expect(result.current.width).toBe(TREE_DEFAULT_WIDTH);
  });

  it('subsequent fresh session inherits reset default via :last', () => {
    const { result, rerender } = renderHook(
      ({ sid }: { sid: string }) =>
        useSessionScopedTreeWidth({ sessionId: sid, dynamicTreeMax: TREE_MAX_DYN }),
      { initialProps: { sid: 'A' } },
    );
    act(() => {
      result.current.setWidth(260);
      result.current.resetWidth();
    });
    rerender({ sid: 'fresh-C' });
    expect(result.current.width).toBe(TREE_DEFAULT_WIDTH);
  });

  it('sessionId=null returns hardcoded default and skips :last fallback', () => {
    localStorage.setItem(RSB_TREE_WIDTH_LAST_KEY, '300');
    const { result } = renderHook(() =>
      useSessionScopedTreeWidth({ sessionId: null, dynamicTreeMax: TREE_MAX_DYN }),
    );
    expect(result.current.width).toBe(TREE_DEFAULT_WIDTH);
    act(() => {
      result.current.setWidth(260);
    });
    expect(localStorage.getItem(`${RSB_TREE_WIDTH_KEY_PREFIX}null`)).toBeNull();
    expect(localStorage.getItem(RSB_TREE_WIDTH_LAST_KEY)).toBe('300');
  });

  it('clamps to TREE_MIN_WIDTH when stored value too small', () => {
    localStorage.setItem(kSession('A'), '50');
    const { result } = renderHook(() =>
      useSessionScopedTreeWidth({ sessionId: 'A', dynamicTreeMax: TREE_MAX_DYN }),
    );
    expect(result.current.width).toBeGreaterThanOrEqual(TREE_MIN_WIDTH);
  });

  it('cleanupSessionLayoutPrefs removes per-session key but not :last', () => {
    localStorage.setItem(kSession('A'), '260');
    localStorage.setItem(RSB_TREE_WIDTH_LAST_KEY, '300');
    cleanupSessionLayoutPrefs('A');
    expect(localStorage.getItem(kSession('A'))).toBeNull();
    expect(localStorage.getItem(RSB_TREE_WIDTH_LAST_KEY)).toBe('300');
  });
});

describe('useSessionScopedTreeWidth drag over embedded webviews', () => {
  afterEach(() => document.body.classList.remove('resizing-pane'));

  const release = () => act(() => { document.dispatchEvent(new MouseEvent('pointerup')); });
  type Hook = { unmount: () => void; rerender: (props: { max: number }) => void };

  it.each<[string, (hook: Hook) => void]>([
    ['pointer release', release],
    ['unmount mid-drag', hook => hook.unmount()],
    ['the tree max changes mid-drag and the pointer is released', (hook) => {
      hook.rerender({ max: TREE_MAX_DYN - 50 });
      release();
    }],
  ])('makes webviews pointer-transparent while dragging and restores them after %s', (_label, finish) => {
    const { result, unmount, rerender } = renderHook(
      ({ max }: { max: number }) => useSessionScopedTreeWidth({ sessionId: 's1', dynamicTreeMax: max }),
      { initialProps: { max: TREE_MAX_DYN } },
    );

    act(() => {
      result.current.handleDragStart({ button: 0, clientX: 600, preventDefault() {} } as unknown as ReactPointerEvent);
    });
    expect(document.body.classList.contains('resizing-pane')).toBe(true);

    act(() => { document.dispatchEvent(new MouseEvent('pointermove', { clientX: 500 })); });
    expect(result.current.width).toBe(TREE_DEFAULT_WIDTH + 100);

    finish({ unmount, rerender });
    expect(document.body.classList.contains('resizing-pane')).toBe(false);
  });
});
