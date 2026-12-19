// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  consumePendingProjectFocus,
  getPendingProjectFocus,
  requestProjectFocus,
  usePendingProjectFocus,
} from '@/state/pendingProjectFocus';

afterEach(() => {
  consumePendingProjectFocus();
});

describe('session-only project focus requests', () => {
  it('records a locate request that carries only a session id', () => {
    requestProjectFocus('', { sessionId: 'session-1' });
    const pending = getPendingProjectFocus();
    expect(pending?.workingDir).toBe('');
    expect(pending?.sessionId).toBe('session-1');
    const firstNonce = pending?.nonce;
    requestProjectFocus('', { sessionId: 'session-1' });
    expect(getPendingProjectFocus()?.nonce).toBeGreaterThan(firstNonce ?? 0);
  });

  it('ignores requests with neither a working dir nor a session id', () => {
    requestProjectFocus('/some/project');
    const before = getPendingProjectFocus();
    requestProjectFocus('');
    expect(getPendingProjectFocus()).toBe(before);
  });

  it('delivers a request made before any subscriber mounts, once consumed it stays cleared', () => {
    requestProjectFocus('', { sessionId: 'pre-mount-1' });
    const first = renderHook(() => usePendingProjectFocus());
    expect(first.result.current?.sessionId).toBe('pre-mount-1');
    act(() => {
      consumePendingProjectFocus();
    });
    expect(first.result.current).toBeNull();
    first.unmount();
    const second = renderHook(() => usePendingProjectFocus());
    expect(second.result.current).toBeNull();
    second.unmount();
  });

  it('delivers a request made while unmounted to the next mount', () => {
    const first = renderHook(() => usePendingProjectFocus());
    first.unmount();
    requestProjectFocus('', { sessionId: 'while-unmounted-1' });
    const second = renderHook(() => usePendingProjectFocus());
    expect(second.result.current?.sessionId).toBe('while-unmounted-1');
    second.unmount();
  });

  it('keeps working-dir requests working', () => {
    requestProjectFocus('/some/project', { sessionId: 'session-2' });
    expect(getPendingProjectFocus()?.workingDir).toBe('/some/project');
    expect(getPendingProjectFocus()?.sessionId).toBe('session-2');
  });
});
