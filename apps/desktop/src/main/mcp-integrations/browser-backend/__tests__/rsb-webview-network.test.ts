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

  it('bounds requests and responses maps to MAX_REQUESTS under high volume and clears inFlight on debugger detach', async () => {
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
    expect(state!.responses.size).toBe(500);
    expect(state!.responses.has('orphan-0')).toBe(false);
    expect(state!.responses.has('orphan-999')).toBe(true);

    harness.emit('detach');
    expect(state!.inFlight.size).toBe(0);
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

  it('tracks live requests exactly across history trimming, >500 bursts, redirects, and orphan completions', async () => {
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
      harness.emit('message', 'Network.requestWillBeSent', {
        requestId: 'burst-0',
        type: 'Fetch',
        request: { method: 'GET', url: 'https://example.test/burst/0-redirected' },
      });
      harness.emit('message', 'Network.loadingFinished', { requestId: 'pre-observe-orphan' });
      for (let i = 1; i < 501; i += 1) {
        harness.emit('message', 'Network.loadingFinished', { requestId: `burst-${i}` });
      }

      let burstSettled = false;
      const waitingBurst = network
        .waitForIdle(harness.wc, { timeoutMs: 2_000, idleMs: 100 })
        .then(() => {
          burstSettled = true;
        });
      await vi.advanceTimersByTimeAsync(500);
      expect(burstSettled).toBe(false);

      harness.emit('message', 'Network.loadingFinished', { requestId: 'burst-0' });
      await vi.advanceTimersByTimeAsync(200);
      await waitingBurst;
      expect(burstSettled).toBe(true);
      network.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps freshly finished aged-out responses ahead of orphans, drops failed responses, and rejects waits on debugger detach', async () => {
    vi.useFakeTimers();
    try {
      const harness = networkHarness();
      const network = new RsbWebviewNetwork({ warn: vi.fn() });
      await network.observe(harness.wc);

      const pendingBody = network.readResponseBody(harness.wc, {
        url: '/api/aged-slow',
        timeoutMs: 2_000,
      });
      await Promise.resolve();

      harness.emit('message', 'Network.requestWillBeSent', {
        requestId: 'aged-slow',
        type: 'XHR',
        request: { method: 'GET', url: 'https://example.test/api/aged-slow' },
      });
      harness.emit('message', 'Network.responseReceived', {
        requestId: 'aged-slow',
        response: { url: 'https://example.test/api/aged-slow', status: 200 },
      });
      for (let i = 0; i < 505; i += 1) {
        const id = `fast-ok-${i}`;
        harness.emit('message', 'Network.requestWillBeSent', {
          requestId: id,
          type: 'Fetch',
          request: { method: 'GET', url: `https://example.test/ok/${i}` },
        });
        harness.emit('message', 'Network.responseReceived', {
          requestId: id,
          response: { url: `https://example.test/ok/${i}`, status: 200 },
        });
        harness.emit('message', 'Network.loadingFinished', { requestId: id });
      }

      harness.emit('message', 'Network.requestWillBeSent', {
        requestId: 'aborted-1',
        type: 'XHR',
        request: { method: 'GET', url: 'https://example.test/aborted' },
      });
      harness.emit('message', 'Network.responseReceived', {
        requestId: 'aborted-1',
        response: { url: 'https://example.test/aborted', status: 200 },
      });
      harness.emit('message', 'Network.loadingFailed', {
        requestId: 'aborted-1',
        errorText: 'net::ERR_ABORTED',
      });

      const states = (network as unknown as {
        states: Map<unknown, { responses: Map<string, unknown> }>;
      }).states;
      const state = states.get(harness.wc)!;
      expect(state.responses.has('aborted-1')).toBe(false);

      harness.emit('message', 'Network.loadingFinished', { requestId: 'aged-slow' });
      harness.emit('message', 'Network.responseReceived', {
        requestId: 'orphan-after-finish',
        response: { url: 'https://example.test/orphan-after', status: 200 },
      });
      expect(state.responses.size).toBe(500);
      expect(state.responses.has('aged-slow')).toBe(true);

      await vi.advanceTimersByTimeAsync(150);
      await expect(pendingBody).resolves.toMatchObject({
        url: 'https://example.test/api/aged-slow',
        body: '{"ok":true}',
      });

      harness.emit('message', 'Network.requestWillBeSent', {
        requestId: 'still-loading',
        type: 'XHR',
        request: { method: 'GET', url: 'https://example.test/still-loading' },
      });
      const idleWhileDetaching = network.waitForIdle(harness.wc, {
        timeoutMs: 2_000,
        idleMs: 100,
      });
      const bodyWhileDetaching = network.readResponseBody(harness.wc, {
        url: '/never-arrives',
        timeoutMs: 2_000,
      });
      const idleRejected = expect(idleWhileDetaching).rejects.toThrow('network monitor detached');
      const bodyRejected = expect(bodyWhileDetaching).rejects.toThrow('network monitor detached');
      await Promise.resolve();

      harness.emit('detach');
      await vi.advanceTimersByTimeAsync(200);
      await idleRejected;
      await bodyRejected;
      network.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('tracks download-capable network activity since a sequence point without flagging pre-existing or completed fetches', async () => {
    const harness = networkHarness();
    const network = new RsbWebviewNetwork({ warn: vi.fn() });
    await network.observe(harness.wc);

    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'pre-existing-sse',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://example.test/events' },
    });

    const beforeCompletedFetch = network.activitySeq(harness.wc);
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'done-fetch',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://example.test/api/data' },
    });
    harness.emit('message', 'Network.loadingFinished', { requestId: 'done-fetch' });
    expect(network.hasDownloadCapableActivitySince(harness.wc, beforeCompletedFetch)).toBe(false);

    const beforeInFlightFetch = network.activitySeq(harness.wc);
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'in-flight-fetch',
      type: 'Fetch',
      request: { method: 'GET', url: 'https://example.test/api/export' },
    });
    expect(network.hasDownloadCapableActivitySince(harness.wc, beforeInFlightFetch)).toBe(true);
    harness.emit('message', 'Network.loadingFinished', { requestId: 'in-flight-fetch' });
    expect(network.hasDownloadCapableActivitySince(harness.wc, beforeInFlightFetch)).toBe(false);

    const beforeDocument = network.activitySeq(harness.wc);
    harness.emit('message', 'Network.requestWillBeSent', {
      requestId: 'doc-nav',
      type: 'Document',
      request: { method: 'GET', url: 'https://example.test/report.csv' },
    });
    harness.emit('message', 'Network.loadingFinished', { requestId: 'doc-nav' });
    expect(network.hasDownloadCapableActivitySince(harness.wc, beforeDocument)).toBe(true);
    network.dispose();
  });
});
