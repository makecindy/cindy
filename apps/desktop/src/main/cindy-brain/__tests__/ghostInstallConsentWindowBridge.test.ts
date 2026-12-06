import { describe, expect, it, vi } from 'vitest';

import type { GhostInstallConsentRequest } from '../../../shared/ghostInstallConsent.js';
import { GhostInstallConsentWindowBridge } from '../ghostInstallConsentWindowBridge.js';

vi.mock('../../maker-ipc/hostConfirmTiming.js', () => ({ HOST_CONFIRM_TIMEOUT_MS: 60_000 }));

const REQUEST: Omit<GhostInstallConsentRequest, 'requestId'> = {
  initiator: 'user',
  origin: 'market',
  facts: { kind: 'install', ghostId: 'weather-chip', name: 'Weather', version: '1.0.0', permissions: [] },
};

function target(id: number, delivered = true) {
  const sent: GhostInstallConsentRequest[] = [];
  const dismissed: string[] = [];
  return {
    sent,
    dismissed,
    target: {
      id,
      send: (request: GhostInstallConsentRequest) => {
        sent.push(request);
        return delivered;
      },
      dismiss: (requestId: string) => dismissed.push(requestId),
    },
  };
}

describe('GhostInstallConsentWindowBridge', () => {
  it.each(['allow', 'deny', 'close', 'account'] as const)('does not queue duplicate task capability prompts across %s', async outcome => {
    const bridge = new GhostInstallConsentWindowBridge();
    const window = target(7);
    const request = {...REQUEST, purpose: 'task-capability' as const};
    const first = bridge.request(window.target, request);
    const duplicates = await Promise.all(Array.from({length: 20}, () => bridge.request(window.target, request)));
    expect(duplicates).toEqual(Array(20).fill(false));
    expect(window.sent).toHaveLength(1);
    if (outcome === 'close') bridge.cancelRequester(7);
    else if (outcome === 'account') bridge.cancelAll();
    else bridge.resolve(7, window.sent[0]!.requestId, outcome === 'allow');
    expect(await first).toBe(outcome === 'allow');
    expect(bridge.pendingCount).toBe(0);
    const next = bridge.request(window.target, request);
    expect(window.sent).toHaveLength(2);
    bridge.resolve(7, window.sent[1]!.requestId, false);
    expect(await next).toBe(false);
  });
  it('only accepts the answer from the window that started the install', async () => {
    const bridge = new GhostInstallConsentWindowBridge();
    const window = target(7);
    const pending = bridge.request(window.target, REQUEST);
    const requestId = window.sent[0]!.requestId;
    expect(bridge.resolve(8, requestId, true)).toBe(false);
    expect(bridge.resolve(7, requestId, true)).toBe(true);
    await expect(pending).resolves.toBe(true);
    expect(window.dismissed).toEqual([requestId]);
    expect(bridge.pendingCount).toBe(0);
  });

  it('treats a malformed answer, a closed window or an account switch as cancel', async () => {
    const bridge = new GhostInstallConsentWindowBridge();
    const a = target(1);
    const b = target(2);
    const c = target(3);
    const malformed = bridge.request(a.target, REQUEST);
    bridge.resolve(1, a.sent[0]!.requestId, 'yes');
    await expect(malformed).resolves.toBe(false);
    const closed = bridge.request(b.target, REQUEST);
    bridge.cancelRequester(2);
    await expect(closed).resolves.toBe(false);
    const boundary = bridge.request(c.target, REQUEST);
    bridge.cancelAll();
    await expect(boundary).resolves.toBe(false);
    expect(c.dismissed).toHaveLength(1);
  });

  it('times out as cancel and asks the window to close the dialog', async () => {
    vi.useFakeTimers();
    try {
      const bridge = new GhostInstallConsentWindowBridge({ timeoutMs: 1000 });
      const window = target(4);
      const pending = bridge.request(window.target, REQUEST);
      vi.advanceTimersByTime(1000);
      await expect(pending).resolves.toBe(false);
      expect(window.dismissed).toEqual([window.sent[0]!.requestId]);
    } finally {
      vi.useRealTimers();
    }
  });

  // MCP refusal persists only for an explicit answer, not a timeout or owner boundary.
  // The local bridge is the real decision entry; no renderer source assertions. Tier: unit.
  it('distinguishes an explicit refusal from cancellation for MCP consent', async () => {
    const bridge = new GhostInstallConsentWindowBridge();
    const window = target(7);
    const onDecision = vi.fn();
    const request = { ...REQUEST, purpose: 'ui-capability' as const };
    const cancelled = bridge.request(window.target, request, { onDecision });
    bridge.cancelAll();
    expect(await cancelled).toBe(false);
    expect(onDecision).not.toHaveBeenCalled();
    const refused = bridge.request(window.target, request, { onDecision });
    expect(bridge.resolve(8, window.sent[1]!.requestId, false)).toBe(false);
    bridge.resolve(7, window.sent[1]!.requestId, false);
    expect(await refused).toBe(false);
    expect(onDecision).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('fails closed when the window cannot receive the request', async () => {
    const bridge = new GhostInstallConsentWindowBridge();
    await expect(bridge.request(target(5, false).target, REQUEST)).rejects.toThrow();
    expect(bridge.pendingCount).toBe(0);
  });

  it('returns defer only when Main explicitly allowed deferAfterEngineTurns', async () => {
    const bridge = new GhostInstallConsentWindowBridge();
    const window = target(7);

    const allowed = bridge.requestOutcome(window.target, {
      ...REQUEST,
      allowDeferAfterEngineTurns: true,
    });
    expect(bridge.resolve(7, window.sent[0]!.requestId, true, { deferAfterEngineTurns: true })).toBe(true);
    await expect(allowed).resolves.toBe('defer');

    const spoofed = bridge.requestOutcome(window.target, REQUEST);
    expect(bridge.resolve(7, window.sent[1]!.requestId, true, { deferAfterEngineTurns: true })).toBe(true);
    await expect(spoofed).resolves.toBe(true);

    const denied = bridge.requestOutcome(window.target, {
      ...REQUEST,
      allowDeferAfterEngineTurns: true,
    });
    expect(bridge.resolve(7, window.sent[2]!.requestId, false, { deferAfterEngineTurns: true })).toBe(true);
    await expect(denied).resolves.toBe(false);
  });
});
