import { describe, expect, it, vi } from 'vitest';
import { ManagedChromeOwnershipError } from '@cindy/browser-control-runtime';

import type {
  BrowserControlRequest,
  BrowserControlResult,
  BrowserProxyRoute,
} from '@cindy/browser-control-runtime';

import { BrowserBackendController } from '../controller.js';
import { ExternalChromeBackend } from '../external-chrome-backend.js';

function fakeLogger() {
  return { warn: vi.fn() };
}

function fakeRuntime(initialRunning = false) {
  let running = initialRunning;
  const call = vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
    if (req.action === 'status') {
      return { ok: true, action: req.action, status: 200, data: { running } };
    }
    if (req.action === 'start') {
      running = true;
      return { ok: true, action: req.action, status: 200, data: { ok: true } };
    }
    if (req.action === 'stop') {
      const stopped = running;
      running = false;
      return { ok: true, action: req.action, status: 200, data: { stopped } };
    }
    return { ok: true, action: req.action, status: 200, data: { request: req } };
  });
  return { call };
}

function createHarness(initialRunning = false) {
  const initial = fakeRuntime(initialRunning);
  const created: Array<{ route: BrowserProxyRoute; runtime: ReturnType<typeof fakeRuntime> }> = [];
  const auth = { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
  let failProxyAuth = () => {};
  const closeAdoptedBrowser = vi.fn(async () => true);
  const isBrowserGone = vi.fn(async () => true);
  const backend = new ExternalChromeBackend(initial, fakeLogger(), {
    createRuntime: (route) => {
      const runtime = fakeRuntime();
      created.push({ route, runtime });
      return runtime;
    },
    createProxyAuth: (_route, _logger, onFailure) => {
      failProxyAuth = onFailure;
      return auth;
    },
    closeAdoptedBrowser,
    isBrowserGone,
    managedUserDataDir: '/managed/browser/Cindy/user-data',
  });
  return {
    backend,
    initial,
    created,
    auth,
    closeAdoptedBrowser,
    isBrowserGone,
    failProxyAuth: () => failProxyAuth(),
  };
}

function switchingHarness() {
  const harness = createHarness();
  const controller = new BrowserBackendController({
    initialKind: 'external',
    externalBackend: harness.backend,
    createRsbBackend: () => ({ kind: 'rsb-webview', ...fakeRuntime(), dispose: vi.fn(async () => {}) }),
    logger: { info: vi.fn(), ...fakeLogger() },
  });
  return { ...harness, controller };
}

describe('managed browser target switching', () => {
  it.each([false, true])('reopens the managed browser after switching back, initially used: %s', async (used) => {
    const { controller, backend } = switchingHarness();
    if (used) await expect(controller.call({ action: 'start' })).resolves.toMatchObject({ ok: true });

    for (let n = 0; n < 2; n++) {
      await controller.setKind('rsb-webview');
      await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: false });
      await controller.setKind('external');
      await expect(backend.call({ action: 'status' })).resolves.toMatchObject({ ok: true, data: { running: false } });
      await expect(controller.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
      await expect(controller.call({ action: 'status' })).resolves.toMatchObject({ ok: true, data: { running: true } });
    }
  });

  it('keeps the managed browser inactive when saving the target fails', async () => {
    const { controller, backend } = switchingHarness();
    await controller.setKind('rsb-webview');
    await expect(controller.setKind('external', async () => {
      throw new Error('save failed');
    })).rejects.toThrow('save failed');
    expect(controller.kind).toBe('rsb-webview');
    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: false });
  });

  it('does not revoke quit quiescence when a queued target switch completes', async () => {
    const { controller, backend, created } = switchingHarness();
    await controller.setKind('rsb-webview');
    const pending = controller.setKind('external');
    backend.beginQuiescence();
    await pending;
    await expect(controller.call({ action: 'start' })).resolves.toMatchObject({
      ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(created).toHaveLength(0);
  });

  it('keeps a failed stop blocked across target switches', async () => {
    const { controller, created, auth } = switchingHarness();
    await controller.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });
    created[0].runtime.call.mockRejectedValueOnce(new Error('stop failed'));
    await controller.setKind('rsb-webview');
    await controller.setKind('external');
    await expect(controller.call({ action: 'start' })).resolves.toMatchObject({
      ok: false, message: expect.stringContaining('stop it before retrying'),
    });
    expect(auth.dispose).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
  });
});

describe('Windows Chrome handoff routes', () => {
  it.each(['status', 'tabs', 'start'] as const)('rechecks an implicit open on %s after its status timed out', async (action) => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    try {
      const opened = { ok: true, action: 'open', status: 200, data: { targetId: 'first' } } as const;
      const call = vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => (
        req.action === 'status'
          ? { ok: true, action: req.action, data: { running: true, pid: 6321 } }
          : { ok: true, action: req.action }
      ));
      const timeout = {
        ok: false, action: 'status', status: 503, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      } as const;
      call.mockResolvedValueOnce({ ok: true, action: 'status', data: { running: false } })
        .mockResolvedValueOnce(opened)
        .mockResolvedValueOnce(timeout)
        .mockResolvedValueOnce(timeout);
      const closeAdoptedBrowser = vi.fn(async () => true);
      const backend = new ExternalChromeBackend({ call }, fakeLogger(), {
        isBrowserGone: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
        managedUserDataDir: '/isolated/browser/profile',
        closeAdoptedBrowser,
      });

      await expect(backend.call({ action: 'open', url: 'about:blank' })).resolves.toEqual(opened);
      await expect(backend.call({ action })).resolves.toMatchObject({ ok: false, action, status: 503 });
      expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'unknown' });
      expect(call.mock.calls.map(([req]) => req.action)).toEqual(['status', 'open', 'status', 'status']);

      await expect(backend.call({ action })).resolves.toMatchObject({ ok: true, action });
      expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'direct' });
      await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
      await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
      expect(closeAdoptedBrowser).not.toHaveBeenCalled();
      expect(call.mock.calls.filter(([req]) => req.action === 'open')).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not trust a foreign profile or a missing PID while an implicit launch is pending', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    try {
      const { call } = fakeRuntime();
      call.mockResolvedValueOnce({ ok: true, action: 'status', data: { running: false } })
        .mockResolvedValueOnce({ ok: true, action: 'open' })
        .mockResolvedValueOnce({ ok: false, action: 'status', status: 503, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' })
        .mockResolvedValueOnce({ ok: true, action: 'status', data: { running: true, pid: 1234 } })
        .mockResolvedValueOnce({ ok: true, action: 'status', data: { running: true, pid: null } });
      const backend = new ExternalChromeBackend({ call }, fakeLogger(), {
        isBrowserGone: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
        managedProfileName: 'Cindy',
      });

      await expect(backend.call({ action: 'open', url: 'about:blank' })).resolves.toMatchObject({ ok: true });
      await expect(backend.call({ action: 'status', profile: 'other' })).resolves.toMatchObject({
        data: { proxy: { mode: 'unknown' } },
      });
      await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: false });
      expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'unknown' });
      expect(call.mock.calls.some(([req]) => req.action === 'tabs')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('revokes a pending implicit launch when the next probe confirms ownership loss', async () => {
    const { call } = fakeRuntime();
    call.mockResolvedValueOnce({ ok: true, action: 'status', data: { running: false } })
      .mockResolvedValueOnce({ ok: true, action: 'open' })
      .mockResolvedValueOnce({ ok: false, action: 'status', status: 503, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' })
      .mockResolvedValueOnce({ ok: false, action: 'status', status: 409, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' });
    const backend = new ExternalChromeBackend({ call }, fakeLogger(), { isBrowserGone: async () => true });

    await expect(backend.call({ action: 'open', url: 'about:blank' })).resolves.toMatchObject({ ok: true });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: false, action: 'tabs', status: 409 });
    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: false, status: 409 });
    expect(call).toHaveBeenCalledTimes(4);
  });

  it('does not register a responsive listener after an unsuccessful implicit open', async () => {
    vi.stubGlobal('process', { ...process, platform: 'win32' });
    try {
      let attempted = false;
      const call = vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'open') {
          attempted = true;
          return { ok: false, action: req.action, message: 'listener ownership could not be verified' };
        }
        return { ok: true, action: req.action, data: { running: attempted && req.action === 'status', pid: null } };
      });
      const terminateManagedPortOwner = vi.fn(async () => false);
      const closeAdoptedBrowser = vi.fn(async () => false);
      const backend = new ExternalChromeBackend({ call }, fakeLogger(), {
        isBrowserGone: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
        closeAdoptedBrowser,
        terminateManagedPortOwner,
      });
      await expect(backend.call({ action: 'open', url: 'about:blank' })).resolves.toMatchObject({ ok: false });
      expect(call).toHaveBeenCalledWith({ action: 'open', url: 'about:blank' });
      await expect(backend.call({ action: 'status' })).resolves.toMatchObject({ data: { proxy: { mode: 'unknown' } } });
      await expect(backend.call({ action: 'doctor' })).resolves.toMatchObject({ ok: true });
      expect(closeAdoptedBrowser).not.toHaveBeenCalled();
      expect(terminateManagedPortOwner).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('revokes a started route on an ownership conflict before the same-route start can reuse it', async () => {
    let ownershipLost = false;
    const current = fakeRuntime();
    const call = vi.fn(async (request: BrowserControlRequest): Promise<BrowserControlResult> => {
      if (ownershipLost && request.action === 'status') {
        return {
          ok: false,
          action: 'status',
          status: 409,
          errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
          message: 'Chrome CDP listener ownership could not be verified.',
        };
      }
      if (ownershipLost && request.action === 'stop') {
        return { ok: true, action: 'stop', status: 200, data: { stopped: false } };
      }
      return await current.call(request);
    });
    const terminateManagedPortOwner = vi.fn(async () => true);
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend({ call }, fakeLogger(), {
      createRuntime: () => ({ call }),
      isBrowserGone: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
      managedUserDataDir: '/isolated/browser/profile',
      terminateManagedPortOwner,
      closeAdoptedBrowser,
    });

    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
    expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'direct' });
    ownershipLost = true;

    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({
      ok: false, action: 'start', status: 409, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'unknown' });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: false });
    await expect(backend.call({ action: 'stop' })).resolves.toMatchObject({ ok: false });
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
    expect(terminateManagedPortOwner).not.toHaveBeenCalled();
  });

  it('preserves a proxy-attachment ownership conflict and leaves recovery to a verified stop', async () => {
    const { backend, auth, created } = createHarness();
    auth.start.mockRejectedValueOnce(new ManagedChromeOwnershipError('Cindy'));

    await expect(backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' })).resolves.toMatchObject({
      ok: false, status: 409, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'unknown' });
    expect(auth.dispose).toHaveBeenCalledOnce();
    expect(created[0].runtime.call.mock.calls.map(([request]) => request.action)).not.toContain('stop');
  });

  it('accepts a verified stop when its managed profile name has surrounding spaces', async () => {
    const current = fakeRuntime();
    let ownershipLost = false;
    const call = vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
      if (ownershipLost && req.action === 'status') {
        return { ok: false, action: req.action, status: 409, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' };
      }
      return await current.call(req);
    });
    const terminateManagedPortOwner = vi.fn(async () => false);
    const closeAdoptedBrowser = vi.fn(async () => false);
    const backend = new ExternalChromeBackend({ call }, fakeLogger(), {
      createRuntime: () => ({ call }),
      managedProfileName: 'Cindy',
      isBrowserGone: async () => true,
      terminateManagedPortOwner,
      closeAdoptedBrowser,
    });
    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
    ownershipLost = true;
    await expect(backend.call({ action: 'status' })).resolves.toMatchObject({ ok: false, status: 409 });

    ownershipLost = false;
    await expect(backend.call({ action: 'stop', profile: ' Cindy ' })).resolves.toMatchObject({
      ok: true, data: { stopped: true },
    });
    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
    await expect(backend.call({ action: 'stop', profile: 'Cindy' })).resolves.toMatchObject({ ok: true });
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
    expect(terminateManagedPortOwner).not.toHaveBeenCalled();
  });

  it('does not bypass a failed handoff stop with generic port reclamation', async () => {
    const stop = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(
      async (req) => ({ ok: false, action: req.action, message: 'Windows Chrome handoff could not be torn down safely.' }),
    );
    const terminateManagedPortOwner = vi.fn(async () => true);
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend({ call: stop }, fakeLogger(), {
      managedUserDataDir: '/isolated/browser/profile',
      terminateManagedPortOwner,
      closeAdoptedBrowser,
    });
    await expect(backend.call({ action: 'stop' })).resolves.toMatchObject({ ok: false });
    expect(terminateManagedPortOwner).not.toHaveBeenCalled();
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
  });

  it('rejects actions fail-closed on transient 503 verification timeout without revoking the active route', async () => {
    let mode: 'ok' | 'timeout' | 'lost' = 'ok';
    const current = fakeRuntime();
    const call = vi.fn(async (request: BrowserControlRequest): Promise<BrowserControlResult> => {
      if (mode === 'timeout' && request.action !== 'stop') {
        return {
          ok: false,
          action: request.action,
          status: 503,
          errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
          message: 'Chrome CDP listener ownership verification did not complete in time.',
        };
      }
      if (mode === 'lost' && request.action !== 'stop') {
        return {
          ok: false,
          action: request.action,
          status: 409,
          errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
          message: 'Chrome CDP listener ownership could not be verified.',
        };
      }
      return await current.call(request);
    });
    const terminateManagedPortOwner = vi.fn(async () => true);
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend({ call }, fakeLogger(), {
      createRuntime: () => ({ call }),
      isBrowserGone: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
      managedUserDataDir: '/isolated/browser/profile',
      terminateManagedPortOwner,
      closeAdoptedBrowser,
    });

    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
    expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'direct' });

    mode = 'timeout';
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      action: 'tabs',
      status: 503,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    await expect(backend.call({ action: 'status' })).resolves.toMatchObject({
      ok: false,
      action: 'status',
      status: 503,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({
      ok: false,
      action: 'start',
      status: 503,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(backend.getEffectiveProxy()).toMatchObject({ mode: 'direct' });

    mode = 'ok';
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });

    mode = 'lost';
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      status: 409,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    mode = 'ok';
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      status: 409,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
    expect(terminateManagedPortOwner).not.toHaveBeenCalled();
  });
});

describe('ExternalChromeBackend proxy lifecycle', () => {
  it('reports kind = external', () => {
    expect(createHarness().backend.kind).toBe('external');
  });

  it('identifies the external backend while preserving runtime status fields', async () => {
    const result: BrowserControlResult = { ok: true, action: 'status', status: 200, data: { ready: true } };
    const call = vi.fn<(req: BrowserControlRequest) => Promise<BrowserControlResult>>(async () => result);
    const backend = new ExternalChromeBackend({ call }, fakeLogger(), {
      isBrowserGone: vi.fn(async () => true),
    });

    const got = await backend.call({ action: 'status' });

    expect(call.mock.calls[0][0]).toEqual({ action: 'status' });
    expect(got.data).toMatchObject({ ready: true, backend: 'external' });
    expect(result.data).toEqual({ ready: true });
  });

  it('passes ordinary requests through and rejects misplaced proxyServer', async () => {
    const { backend, initial } = createHarness();
    const req: BrowserControlRequest = {
      action: 'act',
      targetId: 'tab-1',
      request: { kind: 'click', ref: 'ref-7' },
    };
    await backend.call(req);
    expect(initial.call).toHaveBeenCalledWith(req);

    const invalid = await backend.call({
      action: 'status',
      proxyServer: 'http://user:secret@proxy.test:8080',
    });
    expect(invalid).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
    });
    expect(JSON.stringify(invalid)).not.toContain('secret');
  });

  it('starts direct explicitly and safely restarts an unknown inherited process', async () => {
    const { backend, initial, created, closeAdoptedBrowser } = createHarness(true);
    const status = await backend.call({ action: 'status' });
    expect(status.data).toMatchObject({ proxy: { mode: 'unknown' } });

    const started = await backend.call({ action: 'start' });
    expect(initial.call.mock.calls.map(([req]) => req.action)).toEqual(['status', 'status']);
    expect(closeAdoptedBrowser).toHaveBeenCalledWith(
      'http://127.0.0.1:18800',
      '/managed/browser/Cindy/user-data',
    );
    expect(created).toHaveLength(1);
    expect(created[0].route).toEqual({ mode: 'direct' });
    expect(started.data).toMatchObject({ proxy: { mode: 'direct' } });
  });

  it('closes an inherited process when status cannot establish whether it is running', async () => {
    const initial = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: false,
        action: req.action,
        errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
      })),
    };
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(initial, fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      closeAdoptedBrowser,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    const started = await backend.call({ action: 'start' });

    expect(started.ok).toBe(true);
    expect(closeAdoptedBrowser).toHaveBeenCalled();
  });

  it('keeps repeated same-proxy starts idempotent', async () => {
    const { backend, created } = createHarness();
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });
    expect(created).toHaveLength(1);
    expect(created[0].runtime.call.mock.calls.map(([req]) => req.action)).toEqual(['start', 'status']);
  });

  it('keeps an active proxy route while status and focus raise the existing browser', async () => {
    const { backend, created } = createHarness();
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });

    await backend.call({ action: 'status' });
    await backend.call({ action: 'tabs' });
    await backend.call({ action: 'focus', targetId: 'page-1' });

    expect(created).toHaveLength(1);
    expect(backend.getEffectiveProxy()).toEqual({
      mode: 'proxied',
      server: 'http://proxy-a.test:8080',
    });
    expect(created[0].runtime.call.mock.calls.map(([req]) => req.action)).toEqual([
      'start',
      'status',
      'tabs',
      'focus',
    ]);
  });

  it('restarts on direct → proxy A → proxy B → direct transitions', async () => {
    const { backend, created } = createHarness();
    await backend.call({ action: 'start' });
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });
    await backend.call({ action: 'start', proxyServer: 'https://proxy-b.test:8443' });
    const direct = await backend.call({ action: 'start' });

    expect(created.map(({ route }) => route)).toEqual([
      { mode: 'direct' },
      { mode: 'proxied', server: 'http://proxy-a.test:8080' },
      { mode: 'proxied', server: 'https://proxy-b.test:8443' },
      { mode: 'direct' },
    ]);
    expect(created.slice(0, -1).every(({ runtime }) =>
      runtime.call.mock.calls.some(([req]) => req.action === 'stop'))).toBe(true);
    expect(direct.data).toMatchObject({ proxy: { mode: 'direct' } });
  });

  it('replaces a stopped proxy runtime with direct config before an implicit launch', async () => {
    const { backend, created } = createHarness();
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });

    await backend.call({ action: 'stop' });
    await backend.call({ action: 'tabs' });

    expect(created.map(({ route }) => route)).toEqual([
      { mode: 'proxied', server: 'http://proxy-a.test:8080' },
      { mode: 'direct' },
    ]);
    expect(created[0].runtime.call.mock.calls.map(([request]) => request.action)).toEqual(['start', 'stop', 'status']);
    expect(created[1].runtime.call).toHaveBeenCalledWith({ action: 'tabs' });
  });

  it('rejects an authenticated proxy URL without launching anything', async () => {
    const { backend, created, auth } = createHarness();
    const result = await backend.call({
      action: 'start',
      proxyServer: 'http://u%2Fser:p%40ss%3Aword@proxy.test:8080',
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
    });
    expect(result.message).toMatch(/authenticated proxies are not supported/);
    expect(created).toHaveLength(0);
    expect(auth.start).not.toHaveBeenCalled();
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('u%2Fser');
    expect(serialized).not.toContain('p%40ss');
  });

  it('reports unknown status without forgetting a known proxy route or its auth channel', async () => {
    const { backend, created, auth } = createHarness();
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
    });
    created[0].runtime.call.mockImplementationOnce(async () => ({
      ok: false,
      action: 'status',
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    }));

    const status = await backend.call({ action: 'status' });

    expect(status.data).toEqual({
      backend: 'external',
      proxy: { mode: 'proxied', server: 'http://proxy.test:8080' },
    });
    expect(backend.getEffectiveProxy()).toEqual({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
    });
    expect(auth.dispose).not.toHaveBeenCalled();
  });

  it('blocks a route after a later proxy-auth target failure', async () => {
    const { backend, failProxyAuth } = createHarness();
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
    });

    failProxyAuth();
    const status = await backend.call({ action: 'status' });
    const tabs = await backend.call({ action: 'tabs' });
    const restart = await backend.call({ action: 'start' });

    expect(status.data).toEqual({ running: true, backend: 'external', proxy: { mode: 'unknown' } });
    expect(tabs).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(restart).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('fails closed and stops the new browser when auth setup fails', async () => {
    const initial = fakeRuntime();
    const runtime = fakeRuntime();
    const backend = new ExternalChromeBackend(initial, fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({
        start: async () => { throw new Error('auth setup failed'); },
        dispose: async () => {},
      }),
      isBrowserGone: vi.fn(async () => true),
    });
    const result = await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
    });
    expect(result.ok).toBe(false);
    expect(runtime.call.mock.calls.map(([req]) => req.action)).toEqual(['start', 'stop', 'status']);
    expect(backend.getEffectiveProxy()).toEqual({ mode: 'unknown' });
  });

  it('fails start when proxy auth reports a target failure during setup', async () => {
    const runtime = fakeRuntime();
    const auth = { dispose: vi.fn(async () => {}) };
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: (_route, _logger, onFailure) => ({
        start: async () => { onFailure(); },
        dispose: auth.dispose,
      }),
      isBrowserGone: vi.fn(async () => true),
    });

    const result = await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
    });

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
    });
    expect(runtime.call.mock.calls.map(([request]) => request.action)).toEqual(['start', 'stop', 'status']);
    expect(auth.dispose).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('keeps a direct start idempotent after an implicit launch by open/tabs', async () => {
    let running = false;
    const initial = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running, pid: running ? 6321 : null } };
        }
        if (req.action === 'start') {
          running = true;
          return { ok: true, action: req.action, status: 200, data: { ok: true } };
        }
        if (req.action === 'stop') {
          const stopped = running;
          running = false;
          return { ok: true, action: req.action, status: 200, data: { stopped } };
        }
        running = true;
        return {
          ok: true,
          action: req.action,
          status: 200,
          data: { targetId: 'tab-1', url: 'about:blank' },
        };
      }),
    };
    const created: BrowserProxyRoute[] = [];
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(initial, fakeLogger(), {
      createRuntime: (route) => {
        created.push(route);
        return fakeRuntime();
      },
      closeAdoptedBrowser,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    const implicit = await backend.call({ action: 'open' });
    expect(implicit.ok).toBe(true);

    const restart = await backend.call({ action: 'start' });

    expect(restart.ok).toBe(true);
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
    expect(initial.call.mock.calls.map(([req]) => req.action)).not.toContain('start');
  });

  it('keeps a direct start idempotent after a verified stop then implicit launch', async () => {
    let running = false;
    const initial = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running } };
        }
        if (req.action === 'stop') {
          const stopped = running;
          running = false;
          return { ok: true, action: req.action, status: 200, data: { stopped } };
        }
        running = true;
        return {
          ok: true,
          action: req.action,
          status: 200,
          data: { targetId: 'tab-1', url: 'about:blank' },
        };
      }),
    };
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(initial, fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      closeAdoptedBrowser,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    await backend.call({ action: 'start' });
    await backend.call({ action: 'stop' });
    await backend.call({ action: 'open' });

    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
  });

  it('attributes an implicit launch even when the action itself fails', async () => {
    let running = false;
    const initial = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running, pid: running ? 6321 : null } };
        }
        if (req.action === 'stop') {
          running = false;
          return { ok: true, action: req.action, status: 200, data: { stopped: true } };
        }
        running = true;
        return {
          ok: false,
          action: req.action,
          status: 400,
          errorCode: 'BROWSER_RUNTIME_INVALID_REQUEST',
          message: 'labels/mode=efficient require format=ai',
        };
      }),
    };
    const created: BrowserProxyRoute[] = [];
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(initial, fakeLogger(), {
      createRuntime: (route) => {
        created.push(route);
        return fakeRuntime();
      },
      closeAdoptedBrowser,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    await expect(backend.call({ action: 'snapshot' })).resolves.toMatchObject({ ok: false });

    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });

  it('does not drop a proxied route when status reports a merely-unreachable browser', async () => {
    let reachable = true;
    const proxied = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running: reachable } };
        }
        return { ok: true, action: req.action, status: 200, data: { ok: true } };
      }),
    };
    const auth = { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
    const created: BrowserProxyRoute[] = [];
    let processAlive = false;
    const isBrowserGone = vi.fn(async () => !processAlive);
    const closeAdoptedBrowser = vi.fn(async () => false);
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: (route) => {
        created.push(route);
        return proxied;
      },
      createProxyAuth: () => auth,
      isBrowserGone,
      closeAdoptedBrowser,
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });
    expect(created.map((route) => route.mode)).toEqual(['proxied']);
    processAlive = true;

    reachable = false;
    const status = await backend.call({ action: 'status' });

    expect(status.data).toMatchObject({ proxy: { mode: 'proxied' } });
    expect(auth.dispose).not.toHaveBeenCalled();
    expect(created.map((route) => route.mode)).toEqual(['proxied']);
    expect(isBrowserGone).toHaveBeenCalled();
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('clears a transient readiness block once the browser answers again', async () => {
    let reachable = true;
    let launched = false;
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running: reachable } };
        }
        if (req.action === 'start') launched = true;
        return { ok: true, action: req.action, status: 200, data: { ok: true } };
      }),
    };
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      isBrowserGone: vi.fn(async () => !launched),
      closeAdoptedBrowser: vi.fn(async () => false),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });

    reachable = false;
    await backend.call({ action: 'status' });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: false });

    reachable = true;
    await backend.call({ action: 'status' });

    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
    expect(backend.getEffectiveProxy()).toEqual({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
    });
  });

  it('keeps an auth-failure block even after the browser answers again', async () => {
    const { backend, failProxyAuth } = createHarness();
    await backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });

    failProxyAuth();
    await backend.call({ action: 'status' });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('admits a same-route start through a transient readiness block', async () => {
    let reachable = true;
    let launched = false;
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running: reachable } };
        }
        if (req.action === 'start') launched = true;
        return { ok: true, action: req.action, status: 200, data: { ok: true } };
      }),
    };
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      isBrowserGone: vi.fn(async () => !launched),
      closeAdoptedBrowser: vi.fn(async () => false),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });
    await backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });

    reachable = false;
    await backend.call({ action: 'status' });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });

    await expect(backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' }))
      .resolves.toMatchObject({ ok: true });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
  });

  it('refuses a hard-blocked same-route start', async () => {
    const { backend, failProxyAuth } = createHarness();
    await backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });

    failProxyAuth();

    await expect(backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' });
  });

  it('fails closed when the route is blocked while a call is in flight', async () => {
    let failNow = () => {};
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running: true } };
        }
        if (req.action === 'tabs') {
          failNow();
          return { ok: true, action: req.action, status: 200, data: { tabs: ['leaked'] } };
        }
        return { ok: true, action: req.action, status: 200, data: { ok: true } };
      }),
    };
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: (_route, _logger, onFailure) => {
        failNow = onFailure;
        return { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
      },
      isBrowserGone: vi.fn(async () => false),
      closeAdoptedBrowser: vi.fn(async () => false),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });
    await backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });

    const tabs = await backend.call({ action: 'tabs' });

    expect(tabs).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' });
    expect(JSON.stringify(tabs)).not.toContain('leaked');
  });

  it('keeps an auth-failure block across an unproven status poll', async () => {
    let reachable = true;
    const { backend, created, failProxyAuth, isBrowserGone } = createHarness();
    await backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });
    isBrowserGone.mockImplementation(async () => false);
    const runtimeCall = created[created.length - 1]?.runtime.call;
    if (!runtimeCall) throw new Error('proxied runtime was not created');
    runtimeCall.mockImplementation(async (req: BrowserControlRequest) => ({
      ok: true,
      action: req.action,
      status: 200,
      data: req.action === 'status' ? { running: reachable } : { ok: true },
    }));

    failProxyAuth();
    reachable = false;
    await backend.call({ action: 'status' });
    reachable = true;
    await backend.call({ action: 'status' });

    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('recovers an adopted managed browser on stop instead of blocking forever', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: false } };
        }
        return { ok: true, action: req.action, status: 200, data: { running: true } };
      }),
    };
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(runtime, fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      closeAdoptedBrowser,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    const stopped = await backend.call({ action: 'stop' });

    expect(stopped.ok).toBe(true);
    expect(stopped.data).toMatchObject({ stopped: true });
    expect(closeAdoptedBrowser).toHaveBeenCalledTimes(1);
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
  });

  it('stays blocked when an adopted browser cannot be verified closed', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: false } };
        }
        return { ok: true, action: req.action, status: 200, data: { running: true } };
      }),
    };
    const backend = new ExternalChromeBackend(runtime, fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      closeAdoptedBrowser: vi.fn(async () => false),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      isBrowserGone: vi.fn(async () => true),
    });

    await expect(backend.call({ action: 'stop' })).resolves.toMatchObject({ ok: false });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('terminates the port owner when the adopted close cannot stop the browser', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: false } };
        }
        return { ok: true, action: req.action, status: 200, data: { running: true } };
      }),
    };
    const closeAdoptedBrowser = vi.fn(async () => false);
    const terminateManagedPortOwner = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(runtime, fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      closeAdoptedBrowser,
      terminateManagedPortOwner,
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      isBrowserGone: vi.fn(async () => false),
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });

    const stopped = await backend.call({ action: 'stop' });

    expect(stopped.ok).toBe(true);
    expect(stopped.data).toMatchObject({ stopped: true });
    expect(closeAdoptedBrowser).toHaveBeenCalledTimes(1);
    expect(terminateManagedPortOwner).toHaveBeenCalledTimes(1);
    expect(terminateManagedPortOwner).toHaveBeenCalledWith({
      cdpHttpUrl: 'http://127.0.0.1:18800',
      cdpPort: 18800,
      userDataDir: '/managed/browser/Cindy/user-data',
    });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
  });

  it('reclaims a browser left over from a previous run when a start finds the port taken', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: true,
        action: req.action,
        status: 200,
        data: { running: true },
      })),
    };
    const closeAdoptedBrowser = vi.fn(async () => false);
    const terminateManagedPortOwner = vi.fn(async () => true);
    const created: BrowserProxyRoute[] = [];
    const backend = new ExternalChromeBackend(runtime, fakeLogger(), {
      createRuntime: (route) => {
        created.push(route);
        return fakeRuntime();
      },
      closeAdoptedBrowser,
      terminateManagedPortOwner,
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      isBrowserGone: vi.fn(async () => false),
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });

    const started = await backend.call({ action: 'start' });

    expect(started.ok).toBe(true);
    expect(terminateManagedPortOwner).toHaveBeenCalledTimes(1);
    expect(created).toHaveLength(1);
    expect(created[0]).toEqual({ mode: 'direct' });
  });

  it('refuses the start when neither the adopted close nor the port owner can be stopped', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: true,
        action: req.action,
        status: 200,
        data: { running: true },
      })),
    };
    const backend = new ExternalChromeBackend(runtime, fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      closeAdoptedBrowser: vi.fn(async () => false),
      terminateManagedPortOwner: vi.fn(async () => false),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      isBrowserGone: vi.fn(async () => false),
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });

    const started = await backend.call({ action: 'start' });

    expect(started.ok).toBe(false);
    expect(started.message).toContain('could not be stopped');
  });

  it('reclaims the CDP port when the vendored stop itself fails, instead of hard-blocking', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return {
            ok: false,
            action: req.action,
            status: 500,
            errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
            message: 'stop dispatch failed',
          };
        }
        return { ok: true, action: req.action, status: 200, data: { running: true } };
      }),
    };
    const terminateManagedPortOwner = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({ start: async () => {}, dispose: async () => {} }),
      terminateManagedPortOwner,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });

    const stopped = await backend.call({ action: 'stop' });

    expect(terminateManagedPortOwner).toHaveBeenCalledTimes(1);
    expect(terminateManagedPortOwner).toHaveBeenCalledWith({
      cdpHttpUrl: 'http://127.0.0.1:18800',
      cdpPort: 18800,
      userDataDir: '/managed/browser/Cindy/user-data',
    });
    expect(stopped).toMatchObject({ ok: true, data: { stopped: true } });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
  });

  it('keeps the original stop error for a foreign profile instead of killing the active browser', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return {
            ok: false,
            action: req.action,
            status: 404,
            errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
            message: 'Profile "Cindy-stale" not found.',
          };
        }
        return { ok: true, action: req.action, status: 200, data: { running: true } };
      }),
    };
    const terminateManagedPortOwner = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({ start: async () => {}, dispose: async () => {} }),
      terminateManagedPortOwner,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy-real/user-data',
      managedProfileName: 'Cindy-real',
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });

    const stopped = await backend.call({ action: 'stop', profile: 'Cindy-stale' });

    expect(terminateManagedPortOwner).not.toHaveBeenCalled();
    expect(stopped.ok).toBe(false);
    expect(stopped.message).toContain('Profile "Cindy-stale" not found');
  });

  it('still reclaims after a failed stop that targeted this backend\'s own profile', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return {
            ok: false,
            action: req.action,
            status: 500,
            errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
            message: 'stop dispatch failed',
          };
        }
        return { ok: true, action: req.action, status: 200, data: { running: true } };
      }),
    };
    const terminateManagedPortOwner = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({ start: async () => {}, dispose: async () => {} }),
      terminateManagedPortOwner,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy-real/user-data',
      managedProfileName: 'Cindy-real',
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });

    const stopped = await backend.call({ action: 'stop', profile: 'Cindy-real' });

    expect(terminateManagedPortOwner).toHaveBeenCalledTimes(1);
    expect(stopped).toMatchObject({ ok: true, data: { stopped: true } });
  });

  it('completes a route switch when the vendored stop fails and the termination reclaims the port', async () => {
    const failingStopRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return {
            ok: false,
            action: req.action,
            status: 500,
            errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
            message: 'stop dispatch failed',
          };
        }
        return { ok: true, action: req.action, status: 200, data: { running: true } };
      }),
    };
    const created: BrowserProxyRoute[] = [];
    const terminateManagedPortOwner = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: (route) => {
        created.push(route);
        return route.mode === 'proxied' ? failingStopRuntime : fakeRuntime();
      },
      createProxyAuth: () => ({ start: async () => {}, dispose: async () => {} }),
      terminateManagedPortOwner,
      isBrowserGone: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });
    await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });

    const switched = await backend.call({ action: 'start' });

    expect(switched.ok).toBe(true);
    expect(terminateManagedPortOwner).toHaveBeenCalledTimes(1);
    expect(created.map(({ mode }) => mode)).toEqual(['proxied', 'direct']);
  });

  it('reclaims the CDP port in start-failure cleanup instead of hard-blocking the route', async () => {
    let killed = false;
    const proxiedRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'start') return { ok: true, action: req.action, status: 200 };
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: false } };
        }
        return { ok: true, action: req.action, status: 200, data: { running: !killed } };
      }),
    };
    const isBrowserGone = vi.fn(async () => killed);
    const terminateManagedPortOwner = vi.fn(async () => {
      killed = true;
      return true;
    });
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: (route) => (route.mode === 'proxied' ? proxiedRuntime : fakeRuntime()),
      createProxyAuth: () => ({
        start: async () => { throw new Error('auth setup failed'); },
        dispose: async () => {},
      }),
      terminateManagedPortOwner,
      isBrowserGone,
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      cdpHttpUrl: 'http://127.0.0.1:18800',
    });

    const failedStart = await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
    });

    expect(failedStart.ok).toBe(false);
    expect(terminateManagedPortOwner).toHaveBeenCalledTimes(1);
    expect(terminateManagedPortOwner).toHaveBeenCalledWith(expect.objectContaining({
      userDataDir: '/managed/browser/Cindy/user-data',
    }));
    const restarted = await backend.call({ action: 'start' });
    expect(restarted.ok).toBe(true);
  });

  it('installs the lifetime guard for credential-free proxied launches too', async () => {
    const auth = { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
    const routes: BrowserProxyRoute[] = [];
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      createProxyAuth: (route) => {
        routes.push(route);
        return auth;
      },
      isBrowserGone: vi.fn(async () => true),
    });

    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });

    expect(auth.start).toHaveBeenCalledTimes(1);
    expect(routes[0]).toMatchObject({
      mode: 'proxied',
      allowedHostnames: ['allowed.example'],
    });
    expect(routes[0]?.username).toBeUndefined();

    await backend.call({ action: 'start' });
    expect(auth.start).toHaveBeenCalledTimes(1);
  });

  it('does not report a stop as done when readiness lies about an inherited process', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: false } };
        }
        return { ok: true, action: req.action, status: 200, data: { running: false } };
      }),
    };
    const auth = { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
    const created: BrowserProxyRoute[] = [];
    let launched = false;
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: (route) => { created.push(route); launched = true; return runtime; },
      createProxyAuth: () => auth,
      isBrowserGone: vi.fn(async () => !launched),
      closeAdoptedBrowser: vi.fn(async () => false),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });

    const stopped = await backend.call({ action: 'stop' });

    expect(stopped).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' });
    expect(stopped.data).not.toMatchObject({ stopped: true });
    expect(auth.dispose).not.toHaveBeenCalled();
    expect(created.map((r) => r.mode)).toEqual(['proxied']);
  });

  it('does not restart a same-route browser that is merely busy', async () => {
    let busy = false;
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running: !busy } };
        }
        return { ok: true, action: req.action, status: 200, data: { ok: true } };
      }),
    };
    const created: BrowserProxyRoute[] = [];
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: (route) => { created.push(route); return runtime; },
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      isBrowserGone: vi.fn(async () => created.length === 0),
      closeAdoptedBrowser: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });
    const start = {
      action: 'start' as const,
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    };
    await backend.call(start);
    expect(created).toHaveLength(1);

    busy = true;
    const again = await backend.call(start);

    expect(again.ok).toBe(true);
    expect(created).toHaveLength(1);
    expect(runtime.call.mock.calls.some(([req]) => req.action === 'stop')).toBe(false);
  });

  it('signals an inherited browser as proxy.mode unknown so callers can recover it', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: true,
        action: req.action,
        status: 200,
        data: req.action === 'status' ? { running: true } : { ok: true },
      })),
    };
    const backend = new ExternalChromeBackend(runtime, fakeLogger(), {
      createRuntime: () => runtime,
      isBrowserGone: vi.fn(async () => false),
      closeAdoptedBrowser: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    const status = await backend.call({ action: 'status' });

    expect((status.data as { proxy?: { mode?: string } }).proxy?.mode).toBe('unknown');
    expect(await backend.call({ action: 'tabs' })).toMatchObject({ ok: false });
  });

  it('refuses ordinary actions while a live browser has an unknown route', async () => {
    const initial = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: true,
        action: req.action,
        status: 200,
        data: req.action === 'status' ? { running: true } : { ok: true },
      })),
    };
    const backend = new ExternalChromeBackend(initial, fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      isBrowserGone: vi.fn(async () => false),
      closeAdoptedBrowser: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    const navigated = await backend.call({ action: 'open', url: 'https://example.test/' } as BrowserControlRequest);

    expect(navigated).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' });
    expect(initial.call.mock.calls.map(([req]) => req.action)).not.toContain('open');
    expect((await backend.call({ action: 'status' })).ok).toBe(true);
  });

  it('disposes a browser launched by an action that then failed', async () => {
    let running = false;
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running, pid: running ? 6321 : null } };
        }
        if (req.action === 'stop') {
          running = false;
          return { ok: true, action: req.action, status: 200, data: { stopped: true } };
        }
        running = true;
        return { ok: false, action: req.action, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' };
      }),
    };
    const backend = new ExternalChromeBackend(runtime, fakeLogger(), {
      createRuntime: () => runtime,
      isBrowserGone: vi.fn(async () => !running),
      closeAdoptedBrowser: vi.fn(async () => true),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });

    await backend.call({ action: 'open', url: 'https://example.test/' } as BrowserControlRequest);
    await backend.dispose();

    expect(runtime.call.mock.calls.some(([req]) => req.action === 'stop')).toBe(true);
  });

  it('refuses a same-route start while the route is blocked, and recovers via stop', async () => {
    const { backend, failProxyAuth, created } = createHarness();
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });
    failProxyAuth();

    const blocked = await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });
    expect(blocked).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' });
    expect(created).toHaveLength(1);

    expect((await backend.call({ action: 'stop' })).ok).toBe(true);
    const restarted = await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });
    expect(restarted.ok).toBe(true);
    expect((await backend.call({ action: 'tabs' })).ok).toBe(true);
  });

  it('tears the browser down when the runtime reports containment failed', async () => {
    const { backend, created, auth } = createHarness();
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });
    const runtime = created[0].runtime;
    runtime.call.mockResolvedValueOnce({
      ok: false,
      action: 'act',
      errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      message: 'Navigation blocked: popup chain exceeded the validation budget and the browser '
        + 'could not be torn down; unvalidated pages may still be live',
    });

    await backend.call({
      action: 'act',
      targetId: 't',
      request: { kind: 'click', ref: 'e1' },
    } as BrowserControlRequest);

    expect(runtime.call.mock.calls.some(([req]) => req.action === 'stop')).toBe(true);
    expect(auth.dispose).toHaveBeenCalled();
    expect(backend.getEffectiveProxy()).toEqual({ mode: 'unknown' });
  });

  it('keeps the route blocked when that teardown cannot be verified', async () => {
    const { backend, created, isBrowserGone, closeAdoptedBrowser } = createHarness();
    closeAdoptedBrowser.mockResolvedValue(false);
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });
    const runtime = created[0].runtime;
    isBrowserGone.mockResolvedValue(false);
    runtime.call.mockResolvedValueOnce({
      ok: false,
      action: 'act',
      errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      message: 'Navigation blocked: popup chain exceeded the validation budget and the browser '
        + 'could not be torn down; unvalidated pages may still be live',
    });
    runtime.call.mockResolvedValueOnce({
      ok: true, action: 'stop', status: 200, data: { stopped: false },
    });

    await backend.call({
      action: 'act',
      targetId: 't',
      request: { kind: 'click', ref: 'e1' },
    } as BrowserControlRequest);

    expect(await backend.call({ action: 'tabs' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    await backend.call({ action: 'status' });
    expect(await backend.call({ action: 'tabs' })).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it('releases the block when the teardown after a containment failure is verified', async () => {
    const { backend, created, isBrowserGone } = createHarness();
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });
    const runtime = created[0].runtime;
    isBrowserGone.mockResolvedValue(false);
    runtime.call.mockResolvedValueOnce({
      ok: false,
      action: 'act',
      errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      message: 'Navigation blocked: popup chain exceeded the validation budget and the browser '
        + 'could not be torn down; unvalidated pages may still be live',
    });
    runtime.call.mockResolvedValueOnce({
      ok: true, action: 'stop', status: 200, data: { stopped: false },
    });

    await backend.call({
      action: 'act',
      targetId: 't',
      request: { kind: 'click', ref: 'e1' },
    } as BrowserControlRequest);

    expect(await backend.call({ action: 'tabs' })).toMatchObject({ ok: true });
  });

  it('does not trust a successful vendored stop as proof the process exited', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: true } };
        }
        return { ok: true, action: req.action, status: 200, data: { running: false } };
      }),
    };
    const auth = { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
    const created: BrowserProxyRoute[] = [];
    let launched = false;
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: (route) => { created.push(route); launched = true; return runtime; },
      createProxyAuth: () => auth,
      isBrowserGone: vi.fn(async () => !launched),
      closeAdoptedBrowser: vi.fn(async () => false),
      managedUserDataDir: '/managed/browser/Cindy/user-data',
    });
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
      proxyAllowedHostnames: ['allowed.example'],
    });

    const stopped = await backend.call({ action: 'stop' });

    expect(stopped).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' });
    expect(stopped.data).not.toMatchObject({ stopped: true });
    expect(auth.dispose).not.toHaveBeenCalled();
    expect(created.map((r) => r.mode)).toEqual(['proxied']);
  });

  it('blocks traffic when a stop cannot be verified', async () => {
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'start') return { ok: true, action: req.action, status: 200 };
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: false } };
        }
        if (req.action === 'status') {
          return { ok: false, action: req.action, errorCode: 'BROWSER_RUNTIME_UNAVAILABLE' };
        }
        return { ok: true, action: req.action, status: 200 };
      }),
    };
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      isBrowserGone: vi.fn(async () => false),
    });
    await backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });

    const stopped = await backend.call({ action: 'stop' });
    const tabs = await backend.call({ action: 'tabs' });

    expect(stopped).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      data: { proxy: { mode: 'unknown' } },
    });
    expect(tabs).toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
  });

  it.each(['throw', 'result'] as const)('allows retry after an ENOENT startup %s', async (failureMode) => {
    const spawnError = Object.assign(new Error('spawn chrome.exe ENOENT'), { code: 'ENOENT' });
    let firstRuntime = true;
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => {
        if (!firstRuntime) return fakeRuntime();
        firstRuntime = false;
        return {
          call: async (request: BrowserControlRequest): Promise<BrowserControlResult> => {
            if (request.action === 'start') {
              if (failureMode === 'throw') throw spawnError;
              return {
                ok: false,
                action: 'start',
                errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
                message: spawnError.message,
              };
            }
            return { ok: true, action: request.action, data: { stopped: true, running: false } };
          },
        };
      },
      isBrowserGone: async () => true,
    });

    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({
      ok: false,
      action: 'start',
      errorCode: 'BROWSER_RUNTIME_ACTION_FAILED',
      message: expect.stringContaining('ENOENT'),
    });
    await expect(backend.call({ action: 'start' })).resolves.toMatchObject({ ok: true });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({ ok: true });
    await backend.dispose();
  });

  it('replaces the proxied runtime with direct config after a failed start whose cleanup stop was unverified', async () => {
    let stopVerifiable = false;
    const proxiedRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'start') return { ok: true, action: req.action, status: 200 };
        if (req.action === 'stop') {
          return { ok: true, action: req.action, status: 200, data: { stopped: stopVerifiable } };
        }
        if (req.action === 'status') {
          return { ok: true, action: req.action, status: 200, data: { running: !stopVerifiable } };
        }
        return { ok: true, action: req.action, status: 200 };
      }),
    };
    const created: Array<{ route: BrowserProxyRoute; runtime: ReturnType<typeof fakeRuntime> | typeof proxiedRuntime }> = [];
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: (route) => {
        const runtime = route.mode === 'proxied' ? proxiedRuntime : fakeRuntime();
        created.push({ route, runtime });
        return runtime;
      },
      createProxyAuth: () => ({
        start: async () => { throw new Error('auth setup failed'); },
        dispose: async () => {},
      }),
      isBrowserGone: vi.fn(async () => true),
    });

    const failedStart = await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
    });
    expect(failedStart.ok).toBe(false);
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });

    stopVerifiable = true;
    const stopped = await backend.call({ action: 'stop' });
    expect(stopped.ok).toBe(true);

    expect(created.map(({ route }) => route.mode)).toEqual(['proxied', 'direct']);
    const directRuntime = created[1].runtime;
    const tabs = await backend.call({ action: 'tabs' });
    expect(tabs.ok).toBe(true);
    expect(directRuntime.call.mock.calls.map(([req]) => req.action)).toContain('tabs');
    expect(proxiedRuntime.call.mock.calls.map(([req]) => req.action)).not.toContain('tabs');
  });

  it('serializes concurrent lifecycle calls', async () => {
    const events: string[] = [];
    let releaseStart: (() => void) | undefined;
    const initial = fakeRuntime();
    const runtime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        events.push(`${req.action}:begin`);
        if (req.action === 'start') {
          await new Promise<void>((resolve) => { releaseStart = resolve; });
        }
        events.push(`${req.action}:end`);
        return {
          ok: true,
          action: req.action,
          status: 200,
          data: req.action === 'status' ? { running: true } : { stopped: true },
        };
      }),
    };
    const backend = new ExternalChromeBackend(initial, fakeLogger(), {
      createRuntime: () => runtime,
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      isBrowserGone: vi.fn(async () => true),
    });
    const start = backend.call({ action: 'start', proxyServer: 'http://proxy.test:8080' });
    const stop = backend.call({ action: 'stop' });
    await vi.waitFor(() => expect(releaseStart).toBeTypeOf('function'));
    expect(events).toEqual(['start:begin']);
    releaseStart?.();
    await Promise.all([start, stop]);
    expect(events).toEqual([
      'start:begin', 'start:end', 'stop:begin', 'stop:end', 'status:begin', 'status:end',
    ]);
  });

  it('rejects a late start after quit quiescence instead of relaunching', async () => {
    const { backend, created } = createHarness();
    await backend.call({ action: 'start' });

    backend.beginQuiescence();
    const dispose = backend.dispose();
    const lateStart = backend.call({
      action: 'start',
      proxyServer: 'http://proxy-after-quit.test:8080',
    });

    await expect(lateStart).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    await dispose;
    expect(created).toHaveLength(1);
    expect(created[0].runtime.call.mock.calls.map(([req]) => req.action)).toEqual(['start', 'stop', 'status']);
  });

  it('swallows dispose errors and skips a runtime that was never used', async () => {
    const unused = fakeRuntime();
    const unusedBackend = new ExternalChromeBackend(unused, fakeLogger());
    await expect(unusedBackend.dispose()).resolves.toBeUndefined();
    expect(unused.call).not.toHaveBeenCalled();

    const call = vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
      if (req.action === 'status') return { ok: true, action: req.action, status: 200, data: { running: true } };
      throw new Error('boom');
    });
    const logger = fakeLogger();
    const usedBackend = new ExternalChromeBackend({ call }, logger);
    await usedBackend.call({ action: 'status' });
    await expect(usedBackend.dispose()).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('retains and blocks a known route when dispose cannot stop the browser', async () => {
    const { backend, created, auth } = createHarness();
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy.test:8080',
    });
    const runtime = created[0].runtime;
    runtime.call.mockImplementationOnce(async () => {
      throw new Error('stop failed');
    });

    await expect(backend.dispose()).resolves.toBeUndefined();

    expect(backend.getEffectiveProxy()).toEqual({
      mode: 'proxied',
      server: 'http://proxy.test:8080',
    });
    await expect(backend.call({ action: 'tabs' })).resolves.toMatchObject({
      ok: false,
      errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
    });
    expect(auth.dispose).not.toHaveBeenCalled();
  });

  it('attaches the proxy guard to the live Cindy-real identity, not the isolated default', async () => {
    let cdpHttpUrl = 'http://127.0.0.1:18800';
    let managedUserDataDir = '/managed/browser/Cindy/user-data';
    const auth = { start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) };
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(fakeRuntime(), fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      createProxyAuth: () => auth,
      closeAdoptedBrowser,
      isBrowserGone: vi.fn(async () => true),
      cdpHttpUrl: () => cdpHttpUrl,
      managedUserDataDir: () => managedUserDataDir,
    });

    cdpHttpUrl = 'http://127.0.0.1:18801';
    managedUserDataDir = '/managed/browser/Cindy-real/user-data';
    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy-a.test:8080',
    });

    expect(auth.start).toHaveBeenCalledWith('http://127.0.0.1:18801');
    expect(closeAdoptedBrowser).not.toHaveBeenCalled();
  });

  it('closes an inherited process using the live Cindy-real identity', async () => {
    const closeAdoptedBrowser = vi.fn(async () => true);
    const backend = new ExternalChromeBackend(fakeRuntime(true), fakeLogger(), {
      createRuntime: () => fakeRuntime(),
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      closeAdoptedBrowser,
      isBrowserGone: vi.fn(async () => false),
      cdpHttpUrl: () => 'http://127.0.0.1:18801',
      managedUserDataDir: () => '/managed/browser/Cindy-real/user-data',
    });

    await backend.call({
      action: 'start',
      proxyServer: 'http://proxy-a.test:8080',
    });

    expect(closeAdoptedBrowser).toHaveBeenCalledWith(
      'http://127.0.0.1:18801',
      '/managed/browser/Cindy-real/user-data',
    );
  });
});

describe('ExternalChromeBackend external link handoff', () => {
  it('reports an agent open as tab creation only while it may still create the tab', async () => {
    const seen: Record<string, boolean> = {};
    let isAgentOpeningTab: () => boolean = () => false;
    const handoff = { ensure: vi.fn(), dispose: vi.fn() };
    const backend = new ExternalChromeBackend({
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        seen[req.action] = isAgentOpeningTab();
        return { ok: true, action: req.action, status: 200, data: {} };
      }),
    }, fakeLogger(), {
      isBrowserGone: vi.fn(async () => true),
      createLinkHandoff: (predicate) => {
        isAgentOpeningTab = predicate;
        return handoff;
      },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      await backend.call({ action: 'snapshot' });
      await backend.call({ action: 'open', url: 'https://example.com/' });

      expect(seen).toMatchObject({ snapshot: false, open: true });
      expect(isAgentOpeningTab()).toBe(true);
      vi.setSystemTime(Date.now() + 1_000);
      expect(isAgentOpeningTab()).toBe(false);
      expect(handoff.ensure).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disposes the runtime and linkHandoff on stop and backend dispose without re-ensuring handoff on stop', async () => {
    const initialDispose = vi.fn();
    const proxiedDispose = vi.fn();
    const initialRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: true,
        action: req.action,
        status: 200,
        data: { running: req.action === 'start' },
      })),
      dispose: initialDispose,
    };
    const proxiedRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: true,
        action: req.action,
        status: 200,
        data: { running: req.action === 'start' },
      })),
      dispose: proxiedDispose,
    };
    const handoff = { ensure: vi.fn(), dispose: vi.fn() };
    const backend = new ExternalChromeBackend(initialRuntime, fakeLogger(), {
      createRuntime: (route) => (route.mode === 'proxied' ? proxiedRuntime : initialRuntime),
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      isBrowserGone: vi.fn(async () => true),
      createLinkHandoff: () => handoff,
    });

    expect(handoff.ensure).toHaveBeenCalledTimes(1);
    const ensureCountBeforeStop = handoff.ensure.mock.calls.length;
    await backend.call({ action: 'stop' });
    expect(handoff.ensure).toHaveBeenCalledTimes(ensureCountBeforeStop);
    expect(handoff.dispose).toHaveBeenCalledTimes(1);
    expect(initialDispose).toHaveBeenCalledTimes(1);

    const started = await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });
    expect(started.ok).toBe(true);
    expect(initialDispose).toHaveBeenCalledTimes(2);
    const disposeCountBeforeBackendDispose = handoff.dispose.mock.calls.length;
    await backend.dispose();
    expect(proxiedDispose).toHaveBeenCalledTimes(1);
    expect(handoff.dispose.mock.calls.length).toBeGreaterThan(disposeCountBeforeBackendDispose);
  });

  it('skips linkHandoff.ensure on non-running status, quiesces on dispose(), and disposes previousRuntime when start fails', async () => {
    const initialDispose = vi.fn();
    const failedNextDispose = vi.fn();
    const initialRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: true,
        action: req.action,
        status: 200,
        data: { running: false },
      })),
      dispose: initialDispose,
    };
    const failedNextRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => ({
        ok: req.action !== 'start',
        action: req.action,
        status: req.action === 'start' ? 500 : 200,
        message: req.action === 'start' ? 'launch failed' : undefined,
        data: { running: false },
      })),
      dispose: failedNextDispose,
    };
    const handoff = { ensure: vi.fn(), dispose: vi.fn() };
    const backend = new ExternalChromeBackend(initialRuntime, fakeLogger(), {
      createRuntime: (route) => (route.mode === 'proxied' ? failedNextRuntime : initialRuntime),
      isBrowserGone: vi.fn(async () => true),
      createLinkHandoff: () => handoff,
    });

    expect(handoff.ensure).toHaveBeenCalledTimes(1);
    await backend.call({ action: 'status' });
    expect(handoff.ensure).toHaveBeenCalledTimes(1);
    expect(handoff.dispose).toHaveBeenCalledTimes(1);

    const failedStart = await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });
    expect(failedStart.ok).toBe(false);
    expect(initialDispose.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(failedNextDispose).toHaveBeenCalled();

    const ensureBeforeDispose = handoff.ensure.mock.calls.length;
    await backend.dispose();
    const afterDispose = await backend.call({ action: 'tabs' });
    expect(afterDispose.ok).toBe(false);
    expect(afterDispose.errorCode).toBe('BROWSER_RUNTIME_UNAVAILABLE');
    expect(handoff.ensure).toHaveBeenCalledTimes(ensureBeforeDispose);
  });

  it('disposes the previous linkHandoff before starting a replacement runtime and re-ensures it afterward', async () => {
    const events: string[] = [];
    let running = true;
    const initialRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'stop') {
          running = false;
          events.push('stop-initial');
          return { ok: true, action: 'stop', status: 200, data: { stopped: true } };
        }
        return { ok: true, action: req.action, status: 200, data: { running } };
      }),
      dispose: vi.fn(),
    };
    const replacementRuntime = {
      call: vi.fn(async (req: BrowserControlRequest): Promise<BrowserControlResult> => {
        if (req.action === 'start') {
          running = true;
          events.push('start-replacement');
        }
        return { ok: true, action: req.action, status: 200, data: { running } };
      }),
      dispose: vi.fn(),
    };
    const handoff = {
      ensure: vi.fn(() => {
        events.push('handoff-ensure');
      }),
      dispose: vi.fn(() => {
        events.push('handoff-dispose');
      }),
    };
    const backend = new ExternalChromeBackend(initialRuntime, fakeLogger(), {
      createRuntime: (route) => (route.mode === 'proxied' ? replacementRuntime : initialRuntime),
      createProxyAuth: () => ({ start: vi.fn(async () => {}), dispose: vi.fn(async () => {}) }),
      isBrowserGone: vi.fn(async () => !running),
      createLinkHandoff: () => handoff,
    });
    const adoptedBackend = new ExternalChromeBackend(initialRuntime, fakeLogger(), {
      cdpHttpUrl: 'http://127.0.0.1:18800',
      managedUserDataDir: '/managed/browser/Cindy/user-data',
      createRuntime: () => replacementRuntime,
      closeAdoptedBrowser: vi.fn(async () => {
        running = false;
        events.push('close-adopted');
        return true;
      }),
      isBrowserGone: vi.fn(async () => !running),
      createLinkHandoff: () => handoff,
    });

    events.length = 0;
    const adoptedStart = await adoptedBackend.call({ action: 'start' });
    expect(adoptedStart.ok).toBe(true);
    expect(events).toEqual(['close-adopted', 'handoff-dispose', 'start-replacement', 'handoff-ensure']);

    running = false;
    const directStart = await backend.call({ action: 'start' });
    expect(directStart.ok).toBe(true);
    running = true;
    events.length = 0;
    const switchedStart = await backend.call({ action: 'start', proxyServer: 'http://proxy-a.test:8080' });
    expect(switchedStart.ok).toBe(true);
    expect(events).toEqual(['stop-initial', 'handoff-dispose', 'start-replacement', 'handoff-ensure']);
  });
});
