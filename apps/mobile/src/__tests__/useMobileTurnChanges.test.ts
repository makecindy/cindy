// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';

const h = vi.hoisted(() => ({
  listeners: new Set<(deviceId: string, payload: unknown) => void>(),
  focus: 0,
}));

vi.mock('expo-router', async () => {
  const React = await import('react');
  return {
    useFocusEffect: (cb: () => void | (() => void)) => React.useEffect(cb, [cb, h.focus]),
  };
});

vi.mock('@/auth/authOwnerGeneration', () => ({
  isMobileAuthOwnerCurrent: () => true,
}));

vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteTurnChangesUpdated: (listener: (deviceId: string, payload: unknown) => void) => {
    h.listeners.add(listener);
    return () => {
      h.listeners.delete(listener);
    };
  },
}));

import { useMobileTurnChanges } from '../session/useMobileTurnChanges';

function makeSummary(
  id: string,
  sessionId = 's1',
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    sessionId,
    anchorClientId: id,
    fileCount: 1,
    additions: 2,
    deletions: 1,
    state: 'complete',
    files: [{ path: `src/${id}.ts` }],
    ...extra,
  };
}

function createDeferredInvoke() {
  const pending: Array<{
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  }> = [];
  const invoke = vi.fn(() => new Promise((resolve, reject) => {
    pending.push({ resolve, reject });
  })) as unknown as RemoteInvoke & ReturnType<typeof vi.fn>;
  return { invoke, pending };
}

const owner: MobileAuthOwnerGeneration = { accountId: 'user-1', accountKey: 'acct-1', generation: 1 };

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function pushSummary(id: string, sessionId = 's1', deviceId = 'dev-1', extra: Record<string, unknown> = {}): void {
  act(() => {
    for (const listener of h.listeners) {
      listener(deviceId, { sessionId, summary: makeSummary(id, sessionId, extra) });
    }
  });
}

beforeEach(() => {
  h.listeners.clear();
  h.focus = 0;
});

afterEach(() => {
  cleanup();
});

describe('useMobileTurnChanges', () => {
  it('preserves existing cards when a push arrives before turn-list finishes on re-entry', async () => {
    const { invoke, pending } = createDeferredInvoke();
    const base = { deviceId: 'dev-1', sessionId: 's1', owner, syncKey: 'k1' as string | null, enabled: true, invoke };
    const view = renderHook((props) => useMobileTurnChanges(props), { initialProps: base });

    pending.shift()!.resolve({ ok: true, result: [makeSummary('old1'), makeSummary('old2')] });
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);

    h.focus += 1;
    view.rerender({ ...base });
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);

    pushSummary('new1', 's1', 'dev-1', { additions: 10 });
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2', 'new1']);

    pending.shift()!.resolve({
      ok: true,
      result: [makeSummary('old1'), makeSummary('new1', 's1', { additions: 3 })],
    });
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'new1']);
    expect(view.result.current.find((s) => s.id === 'new1')?.additions).toBe(10);
  });

  it('keeps shown cards when turn-list fails on re-entry or reconnect', async () => {
    const { invoke, pending } = createDeferredInvoke();
    const base = { deviceId: 'dev-1', sessionId: 's1', owner, syncKey: 'k1' as string | null, enabled: true, invoke };
    const view = renderHook((props) => useMobileTurnChanges(props), { initialProps: base });

    pending.shift()!.resolve({ ok: true, result: [makeSummary('old1'), makeSummary('old2')] });
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);

    view.rerender({ ...base, syncKey: 'k2' });
    pending.shift()!.reject(new Error('timeout'));
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);

    h.focus += 1;
    view.rerender({ ...base, syncKey: 'k2' });
    pending.shift()!.resolve({ ok: false });
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);
  });

  it('keeps shown cards across disconnect and reconnect until fresh turn-list arrives', async () => {
    const { invoke, pending } = createDeferredInvoke();
    const base = { deviceId: 'dev-1', sessionId: 's1', owner, syncKey: 'k1' as string | null, enabled: true, invoke };
    const view = renderHook((props) => useMobileTurnChanges(props), { initialProps: base });

    pending.shift()!.resolve({ ok: true, result: [makeSummary('old1'), makeSummary('old2')] });
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);

    view.rerender({ ...base, syncKey: null });
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);
    expect(pending).toHaveLength(0);

    view.rerender({ ...base, syncKey: 'k2' });
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'old2']);
    expect(pending).toHaveLength(1);

    pending.shift()!.resolve({ ok: true, result: [makeSummary('old1'), makeSummary('fresh')] });
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1', 'fresh']);
  });

  it('clears cards immediately when switching tasks without leaking prior summaries', async () => {
    const { invoke, pending } = createDeferredInvoke();
    const base = { deviceId: 'dev-1', sessionId: 's1', owner, syncKey: 'k1' as string | null, enabled: true, invoke };
    const view = renderHook((props) => useMobileTurnChanges(props), { initialProps: base });

    pending.shift()!.resolve({ ok: true, result: [makeSummary('old1')] });
    await flushMicrotasks();
    expect(view.result.current.map((s) => s.id)).toEqual(['old1']);

    view.rerender({ ...base, sessionId: 's2', syncKey: 'k2' });
    expect(view.result.current).toEqual([]);

    pushSummary('s2-live', 's2');
    expect(view.result.current.map((s) => s.id)).toEqual(['s2-live']);

    view.rerender({ ...base, sessionId: 's2', syncKey: 'k2', enabled: false });
    expect(view.result.current).toEqual([]);
  });
});
