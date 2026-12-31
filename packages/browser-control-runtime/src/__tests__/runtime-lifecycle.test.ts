import { beforeEach, describe, expect, it, vi } from 'vitest';

const dispatchMock = vi.hoisted(() => vi.fn());
const openSocketMock = vi.hoisted(() => vi.fn());

vi.mock('../_generated/extension/src/browser/local-dispatch.runtime.js', async (original) => ({
  ...await original<typeof import('../_generated/extension/src/browser/local-dispatch.runtime.js')>(),
  dispatchBrowserControlRequest: dispatchMock,
}));

vi.mock('../recipe-socket.js', () => ({
  openRecipeSocket: openSocketMock,
}));

import { ManagedChromeOwnershipError, ManagedChromeVerificationError } from '../shim/managed-chrome-ownership.js';
import { setBrowserRuntimeConfig } from '../shim/runtime-config-snapshot.js';
import { createBrowserControlRuntime } from '../runtime.js';
import type { BrowserControlRequest } from '../types.js';

function makeSocket() {
  const dispose = vi.fn();
  const unsubscribe = vi.fn();
  return {
    dispose,
    unsubscribe,
    socket: {
      send: vi.fn(async () => ({ root: { nodeId: 1 } })),
      subscribe: () => unsubscribe,
      dispose,
    },
  };
}

describe('createBrowserControlRuntime recipe session lifecycle', () => {
  beforeEach(() => {
    dispatchMock.mockReset();
    openSocketMock.mockReset();
    setBrowserRuntimeConfig({});
  });

  it('reconciles explicit close, cross-profile isolation, case-insensitive prefix, label/alias close, and act:close against live /tabs', async () => {
    const defTab1 = makeSocket();
    const defTab10 = makeSocket();
    const defHex = makeSocket();
    const workTab1 = makeSocket();
    const defTab1Again = makeSocket();
    const defHexAgain = makeSocket();
    const ambigA = makeSocket();
    const ambigB = makeSocket();
    openSocketMock
      .mockResolvedValueOnce(defTab1.socket)
      .mockResolvedValueOnce(defTab10.socket)
      .mockResolvedValueOnce(defHex.socket)
      .mockResolvedValueOnce(workTab1.socket)
      .mockResolvedValueOnce(defTab1Again.socket)
      .mockResolvedValueOnce(defHexAgain.socket)
      .mockResolvedValueOnce(ambigA.socket)
      .mockResolvedValueOnce(ambigB.socket);

    let defaultTabs = [
      { targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/1' },
      { targetId: 'tab-10', wsUrl: 'ws://127.0.0.1/10' },
      { targetId: 'ABCDEF0123', wsUrl: 'ws://127.0.0.1/hex' },
      { targetId: 'LABELED999', label: 'abc', wsUrl: 'ws://127.0.0.1/labeled' },
      { targetId: 'AA111', wsUrl: 'ws://127.0.0.1/a1' },
      { targetId: 'AA222', wsUrl: 'ws://127.0.0.1/a2' },
    ];
    let workTabs = [{ targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/work-1' }];

    const removeMatchingTab = (
      tabs: Array<{ targetId: string; label?: string; wsUrl: string }>,
      needle: string,
    ) => {
      const byLabel = tabs.find((t) => t.label === needle);
      if (byLabel) return tabs.filter((t) => t.targetId !== byLabel.targetId);
      const exact = tabs.find((t) => t.targetId === needle);
      if (exact) return tabs.filter((t) => t.targetId !== exact.targetId);
      const lower = needle.toLowerCase();
      const prefix = tabs.filter((t) => t.targetId.toLowerCase().startsWith(lower));
      if (prefix.length === 1) return tabs.filter((t) => t.targetId !== prefix[0].targetId);
      return tabs;
    };

    dispatchMock.mockImplementation(async (req: { method: string; path: string; query?: Record<string, unknown>; body?: Record<string, unknown> }) => {
      if (req.method === 'GET' && req.path === '/tabs') {
        return {
          status: 200,
          body: { tabs: req.query?.profile === 'work' ? workTabs : defaultTabs },
        };
      }
      if (req.method === 'DELETE' && req.path.startsWith('/tabs/')) {
        const id = decodeURIComponent(req.path.slice('/tabs/'.length));
        if (req.query?.profile === 'work') {
          workTabs = removeMatchingTab(workTabs, id);
        } else {
          defaultTabs = removeMatchingTab(defaultTabs, id);
        }
        return { status: 200, body: { ok: true } };
      }
      if (req.method === 'POST' && req.path === '/act') {
        const id = typeof req.body?.targetId === 'string' ? req.body.targetId : '';
        defaultTabs = removeMatchingTab(defaultTabs, id);
        const returnedTargetId = id === 'tab-10' ? 'tab-1' : id;
        return { status: 200, body: { ok: true, targetId: returnedTargetId } };
      }
      return { status: 200, body: { ok: true } };
    });

    const rt = createBrowserControlRuntime({ config: { browser: { defaultProfile: 'Cindy' } } });
    try {
      const sDef1 = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      const sDef10 = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-10', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      const sHex = ((await rt.call({ action: 'recipeCommand', targetId: 'ABCDEF0123', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      const sWork1 = ((await rt.call({ action: 'recipeCommand', profile: 'work', targetId: 'tab-1', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;

      expect((await rt.call({ action: 'close', targetId: 'abc' })).ok).toBe(true);
      expect(defHex.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'ABCDEF0123', recipeCommand: { method: 'DOM.getDocument', sessionId: sHex } })).ok).toBe(true);

      expect((await rt.call({ action: 'close', targetId: 'tab-1' })).ok).toBe(true);
      expect(defTab1.dispose).toHaveBeenCalledOnce();
      expect(defTab10.dispose).not.toHaveBeenCalled();
      expect(defHex.dispose).not.toHaveBeenCalled();
      expect(workTab1.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef1 } })).ok).toBe(false);
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-10', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef10 } })).ok).toBe(true);

      defaultTabs.push({ targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/1' });
      const sDef1Again = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      expect((await rt.call({ action: 'close', profile: 'work', targetId: 'tab-1' })).ok).toBe(true);
      expect(workTab1.dispose).toHaveBeenCalledOnce();
      expect(defTab1Again.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', profile: 'work', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: sWork1 } })).ok).toBe(false);
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef1Again } })).ok).toBe(true);

      expect((await rt.call({ action: 'close', targetId: 'abcdef' })).ok).toBe(true);
      expect(defHex.dispose).toHaveBeenCalledOnce();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'ABCDEF0123', recipeCommand: { method: 'DOM.getDocument', sessionId: sHex } })).ok).toBe(false);

      expect((await rt.call({ action: 'act', targetId: 'tab-10', request: { kind: 'close' } })).ok).toBe(true);
      expect(defTab10.dispose).toHaveBeenCalledOnce();
      expect(defTab1Again.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-10', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef10 } })).ok).toBe(false);
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef1Again } })).ok).toBe(true);

      defaultTabs.push({ targetId: 'ABCDEF0123', wsUrl: 'ws://127.0.0.1/hex' });
      const sHexAgain = ((await rt.call({ action: 'recipeCommand', targetId: 'ABCDEF0123', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      expect((await rt.call({ action: 'act', targetId: 'abcdef', request: { kind: 'close' } })).ok).toBe(true);
      expect(defHexAgain.dispose).toHaveBeenCalledOnce();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'ABCDEF0123', recipeCommand: { method: 'DOM.getDocument', sessionId: sHexAgain } })).ok).toBe(false);

      await rt.call({ action: 'recipeCommand', targetId: 'AA111', recipeCommand: { method: 'Cindy.begin' } });
      await rt.call({ action: 'recipeCommand', targetId: 'AA222', recipeCommand: { method: 'Cindy.begin' } });
      expect((await rt.call({ action: 'close', targetId: 'aa' })).ok).toBe(true);
      expect(ambigA.dispose).not.toHaveBeenCalled();
      expect(ambigB.dispose).not.toHaveBeenCalled();

      rt.dispose?.();
      expect(defTab1Again.dispose).toHaveBeenCalledOnce();
      expect(ambigA.dispose).toHaveBeenCalledOnce();
      expect(ambigB.dispose).toHaveBeenCalledOnce();
    } finally {
      rt.dispose?.();
    }
  });

  it('isolates recipe sessions across named and default profiles on stop and reclaims remaining on dispose', async () => {
    const implicitDefault = makeSocket();
    const explicitDefault = makeSocket();
    const workSock = makeSocket();
    const personalSock = makeSocket();
    const unnamedDefault = makeSocket();
    const unnamedWork = makeSocket();
    openSocketMock
      .mockResolvedValueOnce(implicitDefault.socket)
      .mockResolvedValueOnce(explicitDefault.socket)
      .mockResolvedValueOnce(workSock.socket)
      .mockResolvedValueOnce(personalSock.socket)
      .mockResolvedValueOnce(unnamedDefault.socket)
      .mockResolvedValueOnce(unnamedWork.socket);

    dispatchMock.mockImplementation(async (req: { method: string; path: string; query?: Record<string, unknown> }) => {
      if (req.method === 'GET' && req.path === '/tabs') {
        const profile = String(req.query?.profile ?? 'Cindy');
        return {
          status: 200,
          body: { tabs: [{ targetId: `tab-${profile}`, wsUrl: `ws://127.0.0.1/${profile}` }] },
        };
      }
      if (req.method === 'POST' && req.path === '/stop') {
        return {
          status: 200,
          body: { ok: true, stopped: true, profile: req.query?.profile ?? 'Cindy' },
        };
      }
      return { status: 200, body: { ok: true } };
    });

    const rt = createBrowserControlRuntime({ config: { browser: { defaultProfile: 'Cindy' } } });
    try {
      await rt.call({ action: 'recipeCommand', targetId: 'tab-Cindy', recipeCommand: { method: 'Cindy.begin' } });
      await rt.call({ action: 'recipeCommand', profile: 'Cindy', targetId: 'tab-Cindy', recipeCommand: { method: 'Cindy.begin' } });
      await rt.call({ action: 'recipeCommand', profile: 'work', targetId: 'tab-work', recipeCommand: { method: 'Cindy.begin' } });
      await rt.call({ action: 'recipeCommand', profile: 'personal', targetId: 'tab-personal', recipeCommand: { method: 'Cindy.begin' } });

      expect((await rt.call({ action: 'stop', profile: 'work' })).ok).toBe(true);
      expect(workSock.dispose).toHaveBeenCalledOnce();
      expect(implicitDefault.dispose).not.toHaveBeenCalled();
      expect(explicitDefault.dispose).not.toHaveBeenCalled();
      expect(personalSock.dispose).not.toHaveBeenCalled();

      expect((await rt.call({ action: 'stop' })).ok).toBe(true);
      expect(implicitDefault.dispose).toHaveBeenCalledOnce();
      expect(explicitDefault.dispose).toHaveBeenCalledOnce();
      expect(personalSock.dispose).not.toHaveBeenCalled();

      rt.dispose?.();
      expect(personalSock.dispose).toHaveBeenCalledOnce();
    } finally {
      rt.dispose?.();
    }

    setBrowserRuntimeConfig({});
    const rtNoConfig = createBrowserControlRuntime();
    try {
      await rtNoConfig.call({ action: 'recipeCommand', targetId: 'tab-Cindy', recipeCommand: { method: 'Cindy.begin' } });
      await rtNoConfig.call({ action: 'recipeCommand', profile: 'work', targetId: 'tab-work', recipeCommand: { method: 'Cindy.begin' } });

      expect((await rtNoConfig.call({ action: 'stop' })).ok).toBe(true);
      expect(unnamedDefault.dispose).toHaveBeenCalledOnce();
      expect(unnamedWork.dispose).not.toHaveBeenCalled();
    } finally {
      rtNoConfig.dispose?.();
    }
    expect(unnamedWork.dispose).toHaveBeenCalledOnce();
  });

  it('reconciles targetless act:close via GET /tabs and skips reclamation when blockedByDialog is true', async () => {
    const defTab1 = makeSocket();
    const defTab2 = makeSocket();
    const workTab1 = makeSocket();
    openSocketMock
      .mockResolvedValueOnce(defTab1.socket)
      .mockResolvedValueOnce(defTab2.socket)
      .mockResolvedValueOnce(workTab1.socket);

    let defaultTabs = [
      { targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/1' },
      { targetId: 'tab-2', wsUrl: 'ws://127.0.0.1/2' },
    ];
    let tabsStatus = 200;
    let tabsRunning = true;
    let actBlockedByDialog = false;
    let tabsCalls = 0;

    dispatchMock.mockImplementation(async (req: { method: string; path: string; query?: Record<string, unknown>; body?: Record<string, unknown> }) => {
      if (req.method === 'GET' && req.path === '/tabs') {
        tabsCalls += 1;
        if (req.query?.profile === 'work') {
          return {
            status: 200,
            body: { running: true, tabs: [{ targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/work-1' }] },
          };
        }
        return {
          status: tabsStatus,
          body: tabsStatus < 400
            ? { running: tabsRunning, tabs: tabsRunning ? defaultTabs : [] }
            : { error: 'tabs unavailable' },
        };
      }
      if (req.method === 'POST' && req.path === '/act') {
        if (actBlockedByDialog) {
          return { status: 200, body: { ok: true, targetId: 'tab-2', blockedByDialog: true } };
        }
        defaultTabs = [{ targetId: 'tab-2', wsUrl: 'ws://127.0.0.1/2' }];
        return { status: 200, body: { ok: true, targetId: 'tab-2' } };
      }
      return { status: 200, body: { ok: true } };
    });

    const rt = createBrowserControlRuntime({ config: { browser: { defaultProfile: 'Cindy' } } });
    try {
      const sDef1 = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      const sDef2 = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-2', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      const sWork1 = ((await rt.call({ action: 'recipeCommand', profile: 'work', targetId: 'tab-1', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;

      const tabsBeforeTargetlessClose = tabsCalls;
      expect((await rt.call({ action: 'act', request: { kind: 'close' } })).ok).toBe(true);
      expect(tabsCalls).toBe(tabsBeforeTargetlessClose + 1);
      expect(defTab1.dispose).toHaveBeenCalledOnce();
      expect(defTab2.dispose).not.toHaveBeenCalled();
      expect(workTab1.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef1 } })).ok).toBe(false);
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-2', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef2 } })).ok).toBe(true);
      expect((await rt.call({ action: 'recipeCommand', profile: 'work', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: sWork1 } })).ok).toBe(true);

      actBlockedByDialog = true;
      const tabsBeforeBlocked = tabsCalls;
      expect((await rt.call({ action: 'act', targetId: 'tab-2', request: { kind: 'close' } })).ok).toBe(true);
      expect((await rt.call({ action: 'act', request: { kind: 'close' } })).ok).toBe(true);
      expect(tabsCalls).toBe(tabsBeforeBlocked);
      expect(defTab2.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-2', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef2 } })).ok).toBe(true);

      actBlockedByDialog = false;
      tabsRunning = false;
      expect((await rt.call({ action: 'act', request: { kind: 'close' } })).ok).toBe(true);
      expect(defTab2.dispose).not.toHaveBeenCalled();
      expect(workTab1.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-2', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef2 } })).ok).toBe(true);

      tabsRunning = true;
      tabsStatus = 500;
      expect((await rt.call({ action: 'act', request: { kind: 'close' } })).ok).toBe(true);
      expect(defTab2.dispose).not.toHaveBeenCalled();
      expect(workTab1.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-2', recipeCommand: { method: 'DOM.getDocument', sessionId: sDef2 } })).ok).toBe(true);

      rt.dispose?.();
      expect(defTab2.dispose).toHaveBeenCalledOnce();
      expect(workTab1.dispose).toHaveBeenCalledOnce();
    } finally {
      rt.dispose?.();
    }
  });

  it('preserves batch results on reconciliation timeout but ends sessions on confirmed ownership loss', async () => {
    const tab = makeSocket();
    const batch = { ok: true, results: [{ ok: true }, { ok: true }] };
    openSocketMock.mockResolvedValueOnce(tab.socket);
    dispatchMock
      .mockResolvedValueOnce({ status: 200, body: { tabs: [{ targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/1' }] } })
      .mockResolvedValueOnce({ status: 200, body: batch })
      .mockRejectedValueOnce(new ManagedChromeVerificationError('Cindy'))
      .mockResolvedValueOnce({ status: 200, body: { ok: true } })
      .mockRejectedValueOnce(new ManagedChromeOwnershipError('Cindy'));

    const rt = createBrowserControlRuntime({ config: { browser: { defaultProfile: 'Cindy' } } });
    try {
      await expect(rt.call({
        action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'Cindy.begin' },
      })).resolves.toMatchObject({ ok: true });
      await expect(rt.call({
        action: 'act',
        request: {
          kind: 'batch',
          actions: [{ kind: 'click', ref: 'e1' }, { kind: 'close', targetId: 'tab-1' }],
        } as unknown as BrowserControlRequest['request'],
      })).resolves.toEqual({ ok: true, action: 'act', status: 200, data: batch });
      expect(dispatchMock).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'GET', path: '/tabs' }));
      expect(tab.dispose).not.toHaveBeenCalled();

      await expect(rt.call({ action: 'close', targetId: 'tab-2' })).resolves.toMatchObject({
        ok: false, status: 409, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      });
      expect(tab.dispose).toHaveBeenCalledOnce();
    } finally {
      rt.dispose?.();
    }
  });

  it('reconciles act:batch close via GET /tabs so failed batches keep tabs alive and multi-tab batches reclaim every closed tab', async () => {
    const tab1 = makeSocket();
    const tab2 = makeSocket();
    const tab3 = makeSocket();
    openSocketMock
      .mockResolvedValueOnce(tab1.socket)
      .mockResolvedValueOnce(tab2.socket)
      .mockResolvedValueOnce(tab3.socket);

    let liveTabs = [
      { targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/1' },
      { targetId: 'tab-2', wsUrl: 'ws://127.0.0.1/2' },
      { targetId: 'tab-3', wsUrl: 'ws://127.0.0.1/3' },
    ];
    let failBeforeClose = true;

    dispatchMock.mockImplementation(async (req: { method: string; path: string }) => {
      if (req.method === 'GET' && req.path === '/tabs') {
        return { status: 200, body: { tabs: liveTabs } };
      }
      if (req.method === 'POST' && req.path === '/act') {
        if (failBeforeClose) {
          return {
            status: 200,
            body: { ok: true, targetId: 'tab-1', results: [{ ok: false, error: 'click failed' }] },
          };
        }
        liveTabs = [{ targetId: 'tab-3', wsUrl: 'ws://127.0.0.1/3' }];
        return {
          status: 200,
          body: { ok: true, targetId: 'tab-3', results: [{ ok: true }, { ok: true }] },
        };
      }
      return { status: 200, body: { ok: true } };
    });

    const rt = createBrowserControlRuntime({ config: { browser: { defaultProfile: 'Cindy' } } });
    try {
      const s1 = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      const s2 = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-2', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;
      const s3 = ((await rt.call({ action: 'recipeCommand', targetId: 'tab-3', recipeCommand: { method: 'Cindy.begin' } })).data as { sessionId: string }).sessionId;

      expect(
        (
          await rt.call({
            action: 'act',
            targetId: 'tab-1',
            request: {
              kind: 'batch',
              actions: [
                { kind: 'click', ref: 'e1' },
                { kind: 'close', targetId: 'tab-1' },
              ],
            } as unknown as BrowserControlRequest['request'],
          })
        ).ok,
      ).toBe(true);
      expect(tab1.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: s1 } })).ok).toBe(true);

      failBeforeClose = false;
      expect(
        (
          await rt.call({
            action: 'act',
            request: {
              kind: 'batch',
              actions: [
                { kind: 'close', targetId: 'tab-1' },
                { kind: 'close', targetId: 'tab-2' },
              ],
            } as unknown as BrowserControlRequest['request'],
          })
        ).ok,
      ).toBe(true);
      expect(tab1.dispose).toHaveBeenCalledOnce();
      expect(tab2.dispose).toHaveBeenCalledOnce();
      expect(tab3.dispose).not.toHaveBeenCalled();
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-1', recipeCommand: { method: 'DOM.getDocument', sessionId: s1 } })).ok).toBe(false);
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-2', recipeCommand: { method: 'DOM.getDocument', sessionId: s2 } })).ok).toBe(false);
      expect((await rt.call({ action: 'recipeCommand', targetId: 'tab-3', recipeCommand: { method: 'DOM.getDocument', sessionId: s3 } })).ok).toBe(true);
    } finally {
      rt.dispose?.();
    }
    expect(tab3.dispose).toHaveBeenCalledOnce();
  });
});
