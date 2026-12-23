import { describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { createGhostPageBridge } from '../../../shared/ghostPageBridge.js';
import { readBoundContextUsage } from '../contextUsageCore.js';

function fixture(contextWindow?: number) {
  const ghost = { enabled: true, approval: { state: 'approved' }, manifest: { subscribe: { topics: ['turn'] } } } as InstalledGhost;
  const session = vi.fn(() => ({
    agentKind: 'codex' as const,
    readCurrentContext: () => ({ routeGeneration: 'a', sample: { usedTokens: 25, sampledAt: 100, contextWindow, content: 'private' } }),
  }));
  const ports = { boundSession: (id: string) => id === 'live' ? 'bound' : null, subscriber: () => ghost, session };
  const send = vi.fn(async (payload: unknown) => readBoundContextUsage(payload, ports));
  const bridge = createGhostPageBridge({ ping: vi.fn(), send }).api;
  return { ghost, session, ports, send, bridge };
}

describe('bound context usage', () => {
  it('projects only usage from the live call', async () => {
    const { bridge, send, session } = fixture(100);
    expect(await bridge.contextUsage({ callId: 'live' })).toEqual({
      ok: true, status: 'available', routeGeneration: 'a', source: 'codex-last-input',
      usedTokens: 25, sampledAt: 100, contextWindow: 100, windowTrusted: true, percentage: 25,
    });
    expect(send).toHaveBeenCalledWith({ type: 'context-usage-request', callId: 'live' });
    expect(session).toHaveBeenCalledWith('bound');
  });

  it.each([undefined, 0, 20, Infinity, 25.5])('omits percentages for untrusted windows %s', async window => {
    const result = await fixture(window).bridge.contextUsage({ callId: 'live' });
    expect(result).toMatchObject({ windowTrusted: false, usedTokens: 25 });
    expect(result).not.toHaveProperty('percentage');
    expect(result).not.toHaveProperty('contextWindow');
  });

  it('rejects expired calls, arbitrary targets and lost permission before session lookup', async () => {
    const { bridge, session, ports, ghost } = fixture();
    const denied = { ok: false, errorCode: 'PERMISSION_DENIED' };
    expect(await bridge.contextUsage({ callId: 'expired' })).toEqual(denied);
    expect(readBoundContextUsage({ callId: 'live', sessionId: 'other' }, ports)).toEqual(denied);
    ghost.enabled = false;
    expect(await bridge.contextUsage({ callId: 'live' })).toEqual(denied);
    ghost.enabled = true;
    ghost.manifest.subscribe = undefined;
    expect(await bridge.contextUsage({ callId: 'live' })).toEqual(denied);
    expect(session).not.toHaveBeenCalled();
  });

  it('distinguishes an unsupported route from a new route without samples', () => {
    const { ports } = fixture();
    const payload = { callId: 'live' };
    expect(readBoundContextUsage(payload, { ...ports, session: () => ({
      agentKind: 'codex', readCurrentContext: () => undefined,
    }) })).toEqual({ ok: false, errorCode: 'UNSUPPORTED' });
    expect(readBoundContextUsage(payload, { ...ports, session: () => ({
      agentKind: 'codex', readCurrentContext: () => ({ routeGeneration: 'b' }),
    }) })).toEqual({ ok: true, status: 'waiting', routeGeneration: 'b' });
  });
});
