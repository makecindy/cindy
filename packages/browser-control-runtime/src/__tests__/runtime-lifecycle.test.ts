import { beforeEach, describe, expect, it, vi } from 'vitest';

const dispatchMock = vi.hoisted(() => vi.fn());
const openSocketMock = vi.hoisted(() => vi.fn());

vi.mock('../_generated/extension/src/browser/local-dispatch.runtime.js', () => ({
  dispatchBrowserControlRequest: dispatchMock,
}));

vi.mock('../recipe-socket.js', () => ({
  openRecipeSocket: openSocketMock,
}));

import { createBrowserControlRuntime } from '../runtime.js';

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
  });

  it('reclaims recipe sessions on tab close, profile stop, global stop, and runtime dispose', async () => {
    const tab1 = makeSocket();
    const tab2 = makeSocket();
    const tabOtherProfile = makeSocket();
    openSocketMock
      .mockResolvedValueOnce(tab1.socket)
      .mockResolvedValueOnce(tab2.socket)
      .mockResolvedValueOnce(tabOtherProfile.socket);

    dispatchMock.mockImplementation(async (req: { method: string; path: string; query?: Record<string, unknown> }) => {
      if (req.method === 'GET' && req.path === '/tabs') {
        const profile = req.query?.profile;
        if (profile === 'work') {
          return {
            status: 200,
            body: { tabs: [{ targetId: 'tab-w1', wsUrl: 'ws://127.0.0.1/w1' }] },
          };
        }
        return {
          status: 200,
          body: {
            tabs: [
              { targetId: 'tab-1', wsUrl: 'ws://127.0.0.1/1' },
              { targetId: 'tab-2', wsUrl: 'ws://127.0.0.1/2' },
            ],
          },
        };
      }
      return { status: 200, body: { ok: true } };
    });

    const rt = createBrowserControlRuntime();
    try {
      const b1 = await rt.call({
        action: 'recipeCommand',
        targetId: 'tab-1',
        recipeCommand: { method: 'Cindy.begin' },
      });
      const b2 = await rt.call({
        action: 'recipeCommand',
        targetId: 'tab-2',
        recipeCommand: { method: 'Cindy.begin' },
      });
      const bw = await rt.call({
        action: 'recipeCommand',
        profile: 'work',
        targetId: 'tab-w1',
        recipeCommand: { method: 'Cindy.begin' },
      });
      expect(b1.ok && b2.ok && bw.ok).toBe(true);
      const s1 = (b1.data as { sessionId: string }).sessionId;
      const s2 = (b2.data as { sessionId: string }).sessionId;
      const sw = (bw.data as { sessionId: string }).sessionId;

      expect((await rt.call({ action: 'close', targetId: 'tab-1' })).ok).toBe(true);
      expect(tab1.dispose).toHaveBeenCalledOnce();
      expect(tab2.dispose).not.toHaveBeenCalled();
      expect(tabOtherProfile.dispose).not.toHaveBeenCalled();
      expect((await rt.call({
        action: 'recipeCommand',
        targetId: 'tab-1',
        recipeCommand: { method: 'DOM.getDocument', sessionId: s1 },
      })).ok).toBe(false);
      expect((await rt.call({
        action: 'recipeCommand',
        targetId: 'tab-2',
        recipeCommand: { method: 'DOM.getDocument', sessionId: s2 },
      })).ok).toBe(true);

      expect((await rt.call({ action: 'stop', profile: 'default' })).ok).toBe(true);
      expect(tab2.dispose).toHaveBeenCalledOnce();
      expect(tabOtherProfile.dispose).not.toHaveBeenCalled();
      expect((await rt.call({
        action: 'recipeCommand',
        profile: 'work',
        targetId: 'tab-w1',
        recipeCommand: { method: 'DOM.getDocument', sessionId: sw },
      })).ok).toBe(true);

      rt.dispose?.();
      expect(tabOtherProfile.dispose).toHaveBeenCalledOnce();
      expect((await rt.call({
        action: 'recipeCommand',
        profile: 'work',
        targetId: 'tab-w1',
        recipeCommand: { method: 'DOM.getDocument', sessionId: sw },
      })).ok).toBe(false);
    } finally {
      rt.dispose?.();
    }
  });
});
