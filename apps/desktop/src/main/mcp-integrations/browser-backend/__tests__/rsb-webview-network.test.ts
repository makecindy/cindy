import { describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';

import { RsbWebviewNetwork } from '../rsb-webview-network.js';

function networkHarness() {
  let attached = false;
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sendCommand = vi.fn(async (method: string) => {
    if (method === 'Network.enable') return {};
    if (method === 'Network.getResponseBody') {
      return { body: '{"ok":true}', base64Encoded: false };
    }
    throw new Error(`unexpected command: ${method}`);
  });
  const electronDebugger = {
    isAttached: () => attached,
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
    }),
    sendCommand,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const group = listeners.get(event) ?? new Set();
      group.add(listener);
      listeners.set(event, group);
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
    },
  };
  const wc = {
    debugger: electronDebugger,
    once: vi.fn(),
  } as unknown as WebContents;
  const emit = (event: string, ...args: unknown[]) => {
    for (const listener of listeners.get(event) ?? []) listener({}, ...args);
  };
  return { wc, emit, electronDebugger, sendCommand };
}

describe('RsbWebviewNetwork', () => {
  it('buffers request outcomes and returns a bounded response body', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);

    const pendingBody = network.readResponseBody(harness.wc, {
      url: '/api/items',
      maxChars: 5,
    });
    await Promise.resolve();
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'request-1',
      type: 'XHR',
      request: { method: 'POST', url: 'https://example.test/api/items' },
    });
    harness.emit('message', 'Network.responseReceived', {
      requestId: 'request-1',
      response: {
        url: 'https://example.test/api/items',
        status: 201,
        headers: {
          'content-type': 'application/json',
          'set-cookie': 'secret=hidden',
        },
      },
    });
    harness.emit('message', 'Network.loadingFinished', { requestId: 'request-1' });

    expect(network.readRequests(harness.wc)).toEqual([
      expect.objectContaining({
        id: 'request-1',
        method: 'POST',
        resourceType: 'xhr',
        status: 201,
        ok: true,
      }),
    ]);
    await expect(pendingBody).resolves.toEqual({
      url: 'https://example.test/api/items',
      status: 201,
      headers: { 'content-type': 'application/json' },
      body: '{"ok"',
      truncated: true,
    });
  });

  it('clears buffered metadata without leaking sensitive request headers', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'request-2',
      type: 'Fetch',
      request: {
        method: 'GET',
        url: 'https://example.test/private',
        headers: { authorization: 'Bearer secret' },
      },
    });

    expect(network.readRequests(harness.wc, { filter: '/private', clear: true })).toHaveLength(1);
    expect(network.readRequests(harness.wc)).toEqual([]);
    expect(JSON.stringify(network.diagnostics())).not.toContain('secret');
  });

  it('waits for a new matching response instead of reusing response history', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'request-old',
      type: 'XHR',
      request: { method: 'GET', url: 'https://example.test/api/state' },
    });
    harness.emit('message', 'Network.responseReceived', {
      requestId: 'request-old',
      response: { url: 'https://example.test/api/state', status: 200 },
    });
    harness.emit('message', 'Network.loadingFinished', { requestId: 'request-old' });

    const pendingBody = network.readResponseBody(harness.wc, {
      url: '/api/state',
      timeoutMs: 1_000,
    });
    await Promise.resolve();
    expect(harness.sendCommand).not.toHaveBeenCalledWith(
      'Network.getResponseBody',
      { requestId: 'request-old' },
    );
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'request-new',
      type: 'XHR',
      request: { method: 'GET', url: 'https://example.test/api/state' },
    });
    harness.emit('message', 'Network.responseReceived', {
      requestId: 'request-new',
      response: { url: 'https://example.test/api/state', status: 200 },
    });
    harness.emit('message', 'Network.loadingFinished', { requestId: 'request-new' });

    await expect(pendingBody).resolves.toMatchObject({
      url: 'https://example.test/api/state',
      body: '{"ok":true}',
    });
    expect(harness.sendCommand).toHaveBeenCalledWith(
      'Network.getResponseBody',
      { requestId: 'request-new' },
    );
  });

  it('removes URL credentials from request and response output', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);
    const pendingBody = network.readResponseBody(harness.wc, {
      url: '/private',
      timeoutMs: 1_000,
    });
    await Promise.resolve();
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'request-secret',
      type: 'XHR',
      request: {
        method: 'GET',
        url: 'https://user:password@example.test/private',
      },
    });
    harness.emit('message', 'Network.responseReceived', {
      requestId: 'request-secret',
      response: {
        url: 'https://user:password@example.test/private',
        status: 200,
      },
    });
    harness.emit('message', 'Network.loadingFinished', { requestId: 'request-secret' });

    expect(network.readRequests(harness.wc)[0].url).toBe('https://example.test/private');
    await expect(pendingBody).resolves.toMatchObject({
      url: 'https://example.test/private',
    });
  });

  it('waits for an actual quiet network window', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);

    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'request-idle',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://example.test/data' },
    });
    const pending = network.waitForIdle(harness.wc, { timeoutMs: 2_000, idleMs: 50 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    harness.emit('message', 'Network.loadingFinished', { requestId: 'request-idle' });
    await expect(pending).resolves.toBeUndefined();
  });

  it('stops pending body and idle waits without debugger commands after dispose', async () => {
    vi.useFakeTimers();
    try {
      const harness = networkHarness();
      const network = new RsbWebviewNetwork({ warn: vi.fn() });
      await network.observe(harness.wc);

      const pendingBody = network.readResponseBody(harness.wc, {
        url: '/api/items',
        timeoutMs: 1_000,
      });
      const pendingIdle = network.waitForIdle(harness.wc, {
        timeoutMs: 1_000,
        idleMs: 500,
      });
      const bodyRejected = expect(pendingBody).rejects.toThrow('network monitor is disposed');
      const idleRejected = expect(pendingIdle).rejects.toThrow('network monitor is disposed');
      await Promise.resolve();
      network.dispose();
      await vi.advanceTimersByTimeAsync(100);

      await bodyRejected;
      await idleRejected;
      expect(harness.sendCommand).not.toHaveBeenCalledWith(
        'Network.getResponseBody',
        expect.anything(),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds inFlight and responses maps to MAX_REQUESTS under high volume of unfinished requests and orphan responses', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);

    for (let i = 0; i < 1500; i += 1) {
      harness.emit('message', 'Network.requestWillBeSent', {
        requestId: `unfinished-${i}`,
        type: 'XHR',
        request: { method: 'GET', url: `https://example.test/stream/${i}` },
      });
    }
    for (let i = 0; i < 1000; i += 1) {
      harness.emit('message', 'Network.responseReceived', {
        requestId: `orphan-${i}`,
        response: { url: `https://example.test/orphan/${i}`, status: 200 },
      });
    }

    const states = (network as unknown as {
      states: Map<unknown, { requests: unknown[]; byRequestId: Map<string, unknown>; inFlight: Set<string>; responses: Map<string, unknown> }>;
    }).states;
    const state = states.get(harness.wc);
    expect(state).toBeDefined();
    expect(state!.requests).toHaveLength(500);
    expect(state!.byRequestId.size).toBe(500);
    expect(state!.inFlight.size).toBe(500);
    expect(state!.inFlight.has('unfinished-0')).toBe(false);
    expect(state!.inFlight.has('unfinished-1499')).toBe(true);
    expect(state!.responses.size).toBe(500);
    expect(state!.responses.has('orphan-0')).toBe(false);
    expect(state!.responses.has('orphan-999')).toBe(true);
    network.dispose();
  });

  it('preserves an in-flight tracked response when orphan responses overflow MAX_REQUESTS', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);

    const pendingBody = network.readResponseBody(harness.wc, {
      url: '/api/slow',
      timeoutMs: 1_000,
    });
    await Promise.resolve();

    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'slow-1',
      type: 'XHR',
      request: { method: 'GET', url: 'https://example.test/api/slow' },
    });
    harness.emit('message', 'Network.responseReceived', {
      requestId: 'slow-1',
      response: { url: 'https://example.test/api/slow', status: 200 },
    });

    for (let i = 0; i < 600; i += 1) {
      harness.emit('message', 'Network.responseReceived', {
        requestId: `orphan-burst-${i}`,
        response: { url: `https://example.test/orphan/${i}`, status: 200 },
      });
    }

    const states = (network as unknown as {
      states: Map<unknown, { responses: Map<string, unknown> }>;
    }).states;
    const state = states.get(harness.wc)!;
    expect(state.responses.size).toBe(500);
    expect(state.responses.has('slow-1')).toBe(true);

    harness.emit('message', 'Network.loadingFinished', { requestId: 'slow-1' });
    await expect(pendingBody).resolves.toMatchObject({
      url: 'https://example.test/api/slow',
      body: '{"ok":true}',
    });
    network.dispose();
  });

  it('bounds inFlight to MAX_REQUESTS even across repeated readRequests({ clear: true }) cycles', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);

    for (let round = 0; round < 4; round += 1) {
      for (let i = 0; i < 200; i += 1) {
        harness.emit('message', 'Network.requestWillBeSent', {
          requestId: `round-${round}-req-${i}`,
          type: 'Fetch',
          request: { method: 'GET', url: `https://example.test/r/${round}/${i}` },
        });
      }
      network.readRequests(harness.wc, { clear: true });
    }

    const states = (network as unknown as {
      states: Map<unknown, { requests: unknown[]; inFlight: Set<string> }>;
    }).states;
    const state = states.get(harness.wc)!;
    expect(state.requests).toHaveLength(0);
    expect(state.inFlight.size).toBe(500);
    expect(state.inFlight.has('round-0-req-0')).toBe(false);
    expect(state.inFlight.has('round-3-req-199')).toBe(true);
    network.dispose();
  });

  it('does not resolve waitForIdle early when a slow request ages out of the 500-item history ring or overflows inFlight', async () => {
    vi.useFakeTimers();
    try {
      const harness = networkHarness();
      const network = new RsbWebviewNetwork({ warn: vi.fn() });
      await network.observe(harness.wc);

      harness.emit('message', 'Network.requestWillBeSent', {
        requestId: 'slow-aged-out',
        type: 'XHR',
        request: { method: 'GET', url: 'https://example.test/slow' },
      });
      for (let i = 0; i < 520; i += 1) {
        const id = `fast-${i}`;
        harness.emit('message', 'Network.requestWillBeSent', {
          requestId: id,
          type: 'Fetch',
          request: { method: 'GET', url: `https://example.test/fast/${i}` },
        });
        harness.emit('message', 'Network.loadingFinished', { requestId: id });
      }

      let idleSettled = false;
      const waitingHistoryRing = network
        .waitForIdle(harness.wc, { timeoutMs: 2_000, idleMs: 100 })
        .then(() => {
          idleSettled = true;
        });
      await vi.advanceTimersByTimeAsync(500);
      expect(idleSettled).toBe(false);

      harness.emit('message', 'Network.loadingFinished', { requestId: 'slow-aged-out' });
      await vi.advanceTimersByTimeAsync(200);
      await waitingHistoryRing;
      expect(idleSettled).toBe(true);

      for (let i = 0; i < 501; i += 1) {
        harness.emit('message', 'Network.requestWillBeSent', {
          requestId: `burst-${i}`,
          type: 'Fetch',
          request: { method: 'GET', url: `https://example.test/burst/${i}` },
        });
      }
      for (let i = 1; i < 501; i += 1) {
        harness.emit('message', 'Network.loadingFinished', { requestId: `burst-${i}` });
      }

      let overflowSettled = false;
      const waitingOverflow = network
        .waitForIdle(harness.wc, { timeoutMs: 2_000, idleMs: 100 })
        .then(() => {
          overflowSettled = true;
        });
      await vi.advanceTimersByTimeAsync(500);
      expect(overflowSettled).toBe(false);

      harness.emit('message', 'Network.loadingFinished', { requestId: 'burst-0' });
      await vi.advanceTimersByTimeAsync(200);
      await waitingOverflow;
      expect(overflowSettled).toBe(true);
      network.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
