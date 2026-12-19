import { EventEmitter } from 'node:events';
import type { SearchEvent } from '@cindy/file-browser-core';
import { FileServiceRpcError } from '@cindy/remote-file-service/client';
import type { FsRpcEvent } from '@cindy/remote-file-service/protocol';
import { describe, expect, it, vi } from 'vitest';

import {
  WslSearchCoordinator,
  type WslSearchManagerLike,
  type WslSearchSenderLike,
} from '../wslSearchCoordinatorCore.js';
import type { ParsedWslPath } from '../wslPathCore.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeSender extends EventEmitter implements WslSearchSenderLike {
  destroyed = false;

  isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('destroyed');
  }
}

interface FakeManagerHarness {
  mgr: WslSearchManagerLike;
  emitSearchEvent: (distro: string, data: SearchEvent) => void;
  hostListenerCount: (distro: string) => number;
  cancelledIds: string[];
  startDeferreds: Array<{ query: string; deferred: Deferred<{ searchId: string }> }>;
}

function createFakeManager(): FakeManagerHarness {
  const listeners = new Map<string, Set<(evt: FsRpcEvent) => void>>();
  const cancelledIds: string[] = [];
  const startDeferreds: Array<{ query: string; deferred: Deferred<{ searchId: string }> }> = [];

  const mgr: WslSearchManagerLike = {
    request: vi.fn(async (distro, method, params) => {
      void distro;
      if (method === 'searchStart') {
        const deferred = createDeferred<{ searchId: string }>();
        startDeferreds.push({ query: (params as { query: string }).query, deferred });
        return deferred.promise as never;
      }
      if (method === 'searchCancel') {
        cancelledIds.push((params as { searchId: string }).searchId);
        return {} as never;
      }
      throw new Error(`unexpected method: ${String(method)}`);
    }),
    onHostEvent(distro, cb) {
      let set = listeners.get(distro);
      if (!set) {
        set = new Set();
        listeners.set(distro, set);
      }
      set.add(cb);
      return () => {
        set?.delete(cb);
      };
    },
  };

  return {
    mgr,
    emitSearchEvent(distro, data) {
      for (const cb of [...(listeners.get(distro) ?? [])]) {
        cb({ event: 'search', data } as FsRpcEvent);
      }
    },
    hostListenerCount(distro) {
      return listeners.get(distro)?.size ?? 0;
    },
    cancelledIds,
    startDeferreds,
  };
}

const FAKE_TARGET: ParsedWslPath = {
  distro: 'Ubuntu',
  posixPath: '/home/pc/repo',
  uncPrefix: '\\\\wsl.localhost\\Ubuntu',
  host: 'wsl.localhost',
};

describe('WslSearchCoordinator', () => {
  it('handles out-of-order searchStart responses on same WebContents without leaking results or active state', async () => {
    const harness = createFakeManager();
    const coordinator = new WslSearchCoordinator({
      getManager: () => harness.mgr,
      resolveTarget: () => FAKE_TARGET,
    });
    const wc = new FakeSender();
    const events1: SearchEvent[] = [];
    const events2: SearchEvent[] = [];
    const fallback1 = vi.fn(async () => ({ ok: true as const, searchId: 'fb-1' }));
    const fallback2 = vi.fn(async () => ({ ok: true as const, searchId: 'fb-2' }));

    const p1 = coordinator.start(
      wc,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'first', caseSensitive: false, maxMatches: 100 },
      (e) => events1.push(e),
      fallback1,
    );
    const p2 = coordinator.start(
      wc,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'second', caseSensitive: false, maxMatches: 100 },
      (e) => events2.push(e),
      fallback2,
    );

    expect(harness.startDeferreds.map((d) => d.query)).toEqual(['first', 'second']);

    harness.startDeferreds[1]!.deferred.resolve({ searchId: 's-2' });
    const r2 = await p2;
    expect(r2).toEqual({ ok: true, searchId: 's-2', replay: [] });
    expect(coordinator.activeCount).toBe(1);

    harness.emitSearchEvent('Ubuntu', {
      type: 'match',
      searchId: 's-1',
      relPath: 'old.ts',
      lineNumber: 1,
      lineText: 'first',
      submatches: [],
    });
    harness.startDeferreds[0]!.deferred.resolve({ searchId: 's-1' });
    const r1 = await p1;

    expect(r1).toEqual({ ok: false, message: 'search cancelled', code: 'SEARCH_CANCELLED' });
    expect(events1).toEqual([]);
    expect(harness.cancelledIds).toEqual(['s-1']);
    expect(coordinator.activeCount).toBe(1);

    harness.emitSearchEvent('Ubuntu', {
      type: 'match',
      searchId: 's-2',
      relPath: 'new.ts',
      lineNumber: 2,
      lineText: 'second',
      submatches: [],
    });
    harness.emitSearchEvent('Ubuntu', {
      type: 'end',
      searchId: 's-2',
      totalMatches: 1,
      totalFiles: 1,
      truncated: false,
    });

    expect(events2.map((e) => e.type)).toEqual(['match', 'end']);
    expect(coordinator.activeCount).toBe(0);
    expect(coordinator.inFlightCount).toBe(0);
    expect(harness.hostListenerCount('Ubuntu')).toBe(0);
    expect(wc.listenerCount('destroyed')).toBe(0);
    expect(fallback1).not.toHaveBeenCalled();
    expect(fallback2).not.toHaveBeenCalled();
  });

  it('never runs stale fallback when an in-flight search fails after being superseded', async () => {
    const harness = createFakeManager();
    const coordinator = new WslSearchCoordinator({
      getManager: () => harness.mgr,
      resolveTarget: () => FAKE_TARGET,
    });
    const wc = new FakeSender();
    const fallback1 = vi.fn(async () => ({ ok: true as const, searchId: 'stale-fb' }));
    const fallback2 = vi.fn(async () => ({ ok: true as const, searchId: 'fb-2' }));

    const p1 = coordinator.start(
      wc,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'old', caseSensitive: false, maxMatches: 100 },
      vi.fn(),
      fallback1,
    );
    const p2 = coordinator.start(
      wc,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'new', caseSensitive: false, maxMatches: 100 },
      vi.fn(),
      fallback2,
    );

    harness.startDeferreds[0]!.deferred.reject(new FileServiceRpcError('CHANNEL_CLOSED', 'lost'));
    const r1 = await p1;
    expect(r1).toEqual({ ok: false, message: 'search cancelled', code: 'SEARCH_CANCELLED' });
    expect(fallback1).not.toHaveBeenCalled();

    harness.startDeferreds[1]!.deferred.resolve({ searchId: 's-2' });
    const r2 = await p2;
    expect(r2).toMatchObject({ ok: true, searchId: 's-2' });
    await coordinator.cancelSearch(wc, 's-2');
    expect(harness.hostListenerCount('Ubuntu')).toBe(0);
    expect(wc.listenerCount('destroyed')).toBe(0);
  });

  it('cleans up listeners and cancels late searchId on window destruction or dispose without affecting another window', async () => {
    const harness = createFakeManager();
    const coordinator = new WslSearchCoordinator({
      getManager: () => harness.mgr,
      resolveTarget: () => FAKE_TARGET,
    });
    const wc1 = new FakeSender();
    const wc2 = new FakeSender();
    const events2: SearchEvent[] = [];

    const p1 = coordinator.start(
      wc1,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'win1', caseSensitive: false, maxMatches: 50 },
      vi.fn(),
      vi.fn(async () => ({ ok: true as const, searchId: 'fb-1' })),
    );
    const p2 = coordinator.start(
      wc2,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'win2', caseSensitive: false, maxMatches: 50 },
      (e) => events2.push(e),
      vi.fn(async () => ({ ok: true as const, searchId: 'fb-2' })),
    );

    harness.startDeferreds[1]!.deferred.resolve({ searchId: 's-win2' });
    expect(await p2).toMatchObject({ ok: true, searchId: 's-win2' });

    wc1.destroy();
    expect(wc1.listenerCount('destroyed')).toBe(0);
    expect(coordinator.activeCount).toBe(1);

    harness.startDeferreds[0]!.deferred.resolve({ searchId: 's-win1-late' });
    expect(await p1).toEqual({ ok: false, message: 'search cancelled', code: 'SEARCH_CANCELLED' });
    expect(harness.cancelledIds).toEqual(['s-win1-late']);

    harness.emitSearchEvent('Ubuntu', {
      type: 'match',
      searchId: 's-win2',
      relPath: 'keep.ts',
      lineNumber: 3,
      lineText: 'win2',
      submatches: [],
    });
    expect(events2).toHaveLength(1);

    const p3 = coordinator.start(
      wc2,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'win2-next', caseSensitive: false, maxMatches: 50 },
      vi.fn(),
      vi.fn(async () => ({ ok: true as const, searchId: 'fb-3' })),
    );
    for (let i = 0; i < 5 && harness.startDeferreds.length < 3; i++) {
      await Promise.resolve();
    }
    expect(harness.startDeferreds).toHaveLength(3);
    expect(coordinator.inFlightCount).toBe(1);
    coordinator.dispose();
    expect(coordinator.activeCount).toBe(0);
    expect(coordinator.inFlightCount).toBe(0);
    expect(harness.hostListenerCount('Ubuntu')).toBe(0);
    expect(wc2.listenerCount('destroyed')).toBe(0);

    harness.startDeferreds[2]!.deferred.resolve({ searchId: 's-after-dispose' });
    expect(await p3).toEqual({ ok: false, message: 'search cancelled', code: 'SEARCH_CANCELLED' });
    expect(harness.cancelledIds).toContain('s-after-dispose');
  });

  it('cancels late fallback search if superseded mid-await and handles pre-cancelled searchId', async () => {
    const harness = createFakeManager();
    const coordinator = new WslSearchCoordinator({
      getManager: () => harness.mgr,
      resolveTarget: () => null,
    });
    const wc = new FakeSender();
    const fbDeferred = createDeferred<{ ok: true; searchId: string }>();
    const onCancelFallback = vi.fn();

    const p1 = coordinator.start(
      wc,
      { workdir: 'C:\\repo', query: 'local-old', caseSensitive: false, maxMatches: 50 },
      vi.fn(),
      () => fbDeferred.promise,
      { onCancelFallback },
    );
    const p2 = coordinator.start(
      wc,
      { workdir: 'C:\\repo', query: 'local-new', caseSensitive: false, maxMatches: 50 },
      vi.fn(),
      async () => ({ ok: true as const, searchId: 'local-2' }),
    );
    expect(await p2).toEqual({ ok: true, searchId: 'local-2' });

    fbDeferred.resolve({ ok: true, searchId: 'local-1-late' });
    expect(await p1).toEqual({ ok: false, message: 'search cancelled', code: 'SEARCH_CANCELLED' });
    expect(onCancelFallback).toHaveBeenCalledWith('local-1-late');

    const wslCoordinator = new WslSearchCoordinator({
      getManager: () => harness.mgr,
      resolveTarget: () => FAKE_TARGET,
    });
    const pPre = wslCoordinator.start(
      wc,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'precancel', caseSensitive: false, maxMatches: 50 },
      vi.fn(),
      vi.fn(async () => ({ ok: true as const, searchId: 'never' })),
    );
    expect(await wslCoordinator.cancelSearch(wc, 's-precancelled')).toBe(false);
    harness.startDeferreds.at(-1)!.deferred.resolve({ searchId: 's-precancelled' });
    expect(await pPre).toEqual({ ok: false, message: 'search cancelled', code: 'SEARCH_CANCELLED' });
    expect(harness.cancelledIds).toContain('s-precancelled');
    expect(wslCoordinator.activeCount).toBe(0);
    expect(wc.listenerCount('destroyed')).toBe(0);
  });

  it('binds explicit cancel and pre-cancel strictly to sender without cancelling or swallowing another window', async () => {
    const harness = createFakeManager();
    const coordinator = new WslSearchCoordinator({
      getManager: () => harness.mgr,
      resolveTarget: () => FAKE_TARGET,
    });
    const wcA = new FakeSender();
    const wcB = new FakeSender();
    const eventsA: SearchEvent[] = [];

    const pActiveA = coordinator.start(
      wcA,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'activeA', caseSensitive: false, maxMatches: 50 },
      (e) => eventsA.push(e),
      vi.fn(async () => ({ ok: true as const, searchId: 'fb-a' })),
    );
    harness.startDeferreds[0]!.deferred.resolve({ searchId: 's-active-a' });
    expect(await pActiveA).toEqual({ ok: true, searchId: 's-active-a', replay: [] });

    expect(await coordinator.cancelSearch(wcB, 's-active-a')).toBe(false);
    expect(harness.cancelledIds).toEqual([]);
    expect(coordinator.activeCount).toBe(1);

    harness.emitSearchEvent('Ubuntu', {
      type: 'match',
      searchId: 's-active-a',
      relPath: 'keep-a.ts',
      lineNumber: 1,
      lineText: 'activeA',
      submatches: [],
    });
    expect(eventsA).toHaveLength(1);

    expect(await coordinator.cancelSearch(wcA, 's-active-a')).toBe(true);
    expect(harness.cancelledIds).toEqual(['s-active-a']);
    expect(coordinator.activeCount).toBe(0);
    expect(wcA.listenerCount('destroyed')).toBe(0);

    const eventsA2: SearchEvent[] = [];
    const pInFlightA = coordinator.start(
      wcA,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'inflightA', caseSensitive: false, maxMatches: 50 },
      (e) => eventsA2.push(e),
      vi.fn(async () => ({ ok: true as const, searchId: 'fb-a2' })),
    );
    expect(await coordinator.cancelSearch(wcB, 's-inflight-a')).toBe(false);
    harness.startDeferreds[1]!.deferred.resolve({ searchId: 's-inflight-a' });
    expect(await pInFlightA).toEqual({ ok: true, searchId: 's-inflight-a', replay: [] });
    expect(harness.cancelledIds).toEqual(['s-active-a']);
    expect(coordinator.activeCount).toBe(1);

    harness.emitSearchEvent('Ubuntu', {
      type: 'match',
      searchId: 's-inflight-a',
      relPath: 'still-a.ts',
      lineNumber: 2,
      lineText: 'inflightA',
      submatches: [],
    });
    expect(eventsA2).toHaveLength(1);

    expect(await coordinator.cancelSearch(wcA, 's-inflight-a')).toBe(true);
    expect(harness.cancelledIds).toEqual(['s-active-a', 's-inflight-a']);

    const pSameSenderLate = coordinator.start(
      wcA,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'lateA', caseSensitive: false, maxMatches: 50 },
      vi.fn(),
      vi.fn(async () => ({ ok: true as const, searchId: 'fb-a3' })),
    );
    expect(await coordinator.cancelSearch(wcA, 's-wrong-id')).toBe(false);
    expect(await coordinator.cancelSearch(wcA, 's-late-a')).toBe(false);
    harness.startDeferreds[2]!.deferred.resolve({ searchId: 's-late-a' });
    expect(await pSameSenderLate).toEqual({
      ok: false,
      message: 'search cancelled',
      code: 'SEARCH_CANCELLED',
    });
    expect(harness.cancelledIds).toEqual(['s-active-a', 's-inflight-a', 's-late-a']);

    expect(await coordinator.cancelSearch(wcA, 's-before-dispose')).toBe(false);
    coordinator.dispose();
    const pAfterDispose = coordinator.start(
      wcA,
      { workdir: '\\\\wsl.localhost\\Ubuntu\\home\\pc\\repo', query: 'afterDispose', caseSensitive: false, maxMatches: 50 },
      vi.fn(),
      vi.fn(async () => ({ ok: true as const, searchId: 'fb-a4' })),
    );
    harness.startDeferreds[3]!.deferred.resolve({ searchId: 's-before-dispose' });
    expect(await pAfterDispose).toEqual({ ok: true, searchId: 's-before-dispose', replay: [] });
    expect(await coordinator.cancelSearch(wcA, 's-before-dispose')).toBe(true);
    expect(coordinator.activeCount).toBe(0);
    expect(coordinator.inFlightCount).toBe(0);
    expect(harness.hostListenerCount('Ubuntu')).toBe(0);
    expect(wcA.listenerCount('destroyed')).toBe(0);
    expect(wcB.listenerCount('destroyed')).toBe(0);
  });
});
