import { describe, expect, it, vi } from 'vitest';

import type { BrowserControlRequest, BrowserControlResult } from '@cindy/browser-control-runtime';

import { BrowserBackendController, resolveBackendProfile } from '../controller.js';
import { createBrowserProfileLifecycleQueue } from '../../browser-real-profile/runtime-stop.js';
import type { BackendKind, BrowserBackend } from '../types.js';

function fakeLogger() {
  return { info: vi.fn(), warn: vi.fn() };
}

function fakeBackend(kind: BackendKind): BrowserBackend & {
  call: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
} {
  let disposed = false;
  const call = vi.fn(async (request: BrowserControlRequest): Promise<BrowserControlResult> =>
    disposed
      ? {
          ok: false,
          action: request.action,
          errorCode: 'BROWSER_RUNTIME_UNAVAILABLE',
          message: 'browser backend is disposing',
        }
      : { ok: true, action: request.action, status: 200, data: { kind } },
  );
  const dispose = vi.fn(async () => {
    disposed = true;
  });
  return { kind, call, dispose };
}

describe('BrowserBackendController', () => {
  it.each(['cancel', 'switch', 'unconfirmed'])('guards a late temporary open after %s', async scenario => {
    const sidebar = fakeBackend('rsb-webview');
    const external = fakeBackend('external');
    const controller = new BrowserBackendController({
      initialKind: 'rsb-webview', externalBackend: external, createRsbBackend: () => sidebar, logger: fakeLogger(),
    });
    let complete!: (result: BrowserControlResult) => void;
    sidebar.call.mockReturnValueOnce(new Promise<BrowserControlResult>(resolve => { complete = resolve; }));
    const opened = controller.call({ action: 'open', temporary: true, __mcpSessionId: 's' });
    if (scenario === 'switch') await controller.setKind('external');
    controller.releaseTemporaryTabs('s');
    complete({ action: 'open', ok: true, data: { tabId: 'new', temporary: scenario !== 'unconfirmed' } });
    await opened;
    expect(sidebar.call).toHaveBeenCalledTimes(scenario === 'cancel' ? 2 : 1);
    if (scenario === 'cancel') expect(sidebar.call).toHaveBeenLastCalledWith({
      action: 'close', targetId: 'new', __mcpSessionId: 's', temporary: true,
    });
    expect(external.call).not.toHaveBeenCalled();
    await controller.dispose();
  });

  it('exposes stable scope identities across queued, applied and return transitions', async () => {
    const external = fakeBackend('external');
    let release!: () => void;
    const controller = new BrowserBackendController({
      initialKind: 'external', externalBackend: external,
      createRsbBackend: () => fakeBackend('rsb-webview'), logger: fakeLogger(),
    });
    const initial = controller.getBackendScope();
    expect(controller.getBackendScope()).toEqual(initial);
    const changed = controller.setKind('rsb-webview', () => new Promise<void>(resolve => { release = resolve; }));
    const queued = controller.getBackendScope();
    expect(queued.lifecycle).not.toBe(initial.lifecycle);
    expect(queued.backend).toBe(initial.backend);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    release();
    await changed;
    const applied = controller.getBackendScope();
    expect(applied.lifecycle).not.toBe(queued.lifecycle);
    expect(applied.backend).not.toBe(queued.backend);
    await controller.setKind('external');
    const returned = controller.getBackendScope();
    expect(returned.backend).toBe(initial.backend);
    expect(returned.lifecycle).not.toBe(initial.lifecycle);
  });

  it.each(['resolve', 'reject'] as const)('scopes profile consent changes without another queue or backend selection (%s)', async outcome => {
    const profileQueue = createBrowserProfileLifecycleQueue();
    const controller = new BrowserBackendController({
      initialKind: 'external', externalBackend: fakeBackend('external'),
      createRsbBackend: () => fakeBackend('rsb-webview'), logger: fakeLogger(),
    });
    let enabled = true;
    const initial = controller.getBackendScope();
    await profileQueue.run(async () => undefined);
    expect(controller.getBackendScope()).toEqual(initial);
    let release!: () => void;
    const change = controller.runLifecycle(() => profileQueue.run(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      if (outcome === 'reject') throw new Error('stop failed');
      enabled = false;
      return enabled;
    }));
    const queued = controller.getBackendScope();
    expect(queued.lifecycle).not.toBe(initial.lifecycle);
    expect(queued.backend).toBe(initial.backend);
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const settled = outcome === 'reject'
      ? expect(change).rejects.toThrow('stop failed') : expect(change).resolves.toBe(false);
    let releaseLater!: () => void;
    const later = controller.runLifecycle(() => profileQueue.run(() => new Promise<void>(resolve => { releaseLater = resolve; })));
    const bothQueued = controller.getBackendScope();
    release();
    await settled;
    expect(controller.getBackendScope().lifecycle).not.toBe(queued.lifecycle);
    const firstSettled = controller.getBackendScope();
    await vi.waitFor(() => expect(releaseLater).toBeTypeOf('function'));
    releaseLater();
    await later;
    expect(firstSettled.lifecycle).not.toBe(bothQueued.lifecycle);
    expect(controller.getBackendScope().lifecycle).not.toBe(firstSettled.lifecycle);
    expect(enabled).toBe(outcome === 'reject');
    await controller.runLifecycle(() => profileQueue.run(async () => { enabled = true; }));
    expect(enabled).toBe(true);
    expect(controller.getBackendScope().lifecycle).not.toBe(initial.lifecycle);
    expect(controller.getBackendScope().backend).toBe(initial.backend);
    await Promise.all([
      controller.setKind('rsb-webview'),
      controller.runLifecycle(() => profileQueue.run(async () => { enabled = false; })),
    ]);
    expect(controller.kind).toBe('rsb-webview');
    expect(enabled).toBe(false);
  });

  it('serializes reset cleanup after outgoing profile disposal without deadlocking', async () => {
    const queue = createBrowserProfileLifecycleQueue();
    const external = fakeBackend('external');
    const events: string[] = [];
    let release!: () => void;
    const busy = queue.run(() => new Promise<void>((resolve) => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    external.dispose.mockImplementation(() => queue.run(async () => { events.push('dispose'); }));
    const controller = new BrowserBackendController({
      initialKind: 'external', externalBackend: external,
      createRsbBackend: () => fakeBackend('rsb-webview'), logger: fakeLogger(),
    });
    const change = controller.setKind('rsb-webview');
    await vi.waitFor(() => expect(external.dispose).toHaveBeenCalledOnce());
    const reset = controller.setKind('external', () => queue.run(async () => { events.push('reset'); }));
    release();
    await Promise.all([busy, change, reset]);
    expect(events).toEqual(['dispose', 'reset']);
    expect(controller.kind).toBe('external');
    await expect(controller.setKind('rsb-webview', async () => { throw new Error('cleanup failed'); }))
      .rejects.toThrow('cleanup failed');
    expect(controller.kind).toBe('external');
  });

  it('does not save a selection when its backend factory fails', async () => {
    const persistKind = vi.fn();
    const controller = new BrowserBackendController({
      initialKind: 'external', externalBackend: fakeBackend('external'),
      createRsbBackend: () => { throw new Error('factory failed'); }, persistKind, logger: fakeLogger(),
    });
    await expect(controller.setKind('rsb-webview')).rejects.toThrow('factory failed');
    expect(persistKind).not.toHaveBeenCalled();
    expect(controller.kind).toBe('external');
  });

  it('clears an override on reset without losing a later same-kind explicit choice', async () => {
    let override: BackendKind | undefined = 'external';
    const persistKind = vi.fn((kind: BackendKind) => { override = kind; });
    const clearOverride = vi.fn(() => { override = undefined; });
    const controller = new BrowserBackendController({
      initialKind: 'external', externalBackend: fakeBackend('external'),
      createRsbBackend: () => fakeBackend('rsb-webview'), persistKind, logger: fakeLogger(),
    });
    await controller.setKind('external', clearOverride);
    expect(override).toBeUndefined();
    expect(persistKind).not.toHaveBeenCalled();
    await Promise.all([
      controller.setKind('external', clearOverride),
      controller.setKind('external'),
    ]);
    expect(override).toBe('external');
    expect(persistKind).toHaveBeenCalledOnce();
  });

  it('keeps the active backend usable when saving fails, then retries the selection', async () => {
    const external = fakeBackend('external');
    const embedded = fakeBackend('rsb-webview');
    const createRsbBackend = vi.fn(() => embedded);
    const persistKind = vi.fn().mockImplementationOnce(() => { throw new Error('disk full'); });
    const controller = new BrowserBackendController({
      initialKind: 'external', externalBackend: external, createRsbBackend, persistKind, logger: fakeLogger(),
    });
    await expect(controller.setKind('rsb-webview')).rejects.toThrow('disk full');
    expect(controller.kind).toBe('external');
    expect(await controller.call({ action: 'status' })).toMatchObject({ data: { kind: 'external' } });
    expect(external.dispose).not.toHaveBeenCalled();
    await expect(controller.setKind('rsb-webview')).resolves.toBe(true);
    expect(persistKind.mock.calls).toEqual([['rsb-webview'], ['rsb-webview']]);
    expect(createRsbBackend).toHaveBeenCalledTimes(2);
    expect(external.dispose).toHaveBeenCalledOnce();
    expect(embedded.dispose).not.toHaveBeenCalled();
  });

  it('persists overlapping selections in the same order as activation', async () => {
    const external = fakeBackend('external');
    let release!: () => void;
    external.dispose.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const persistKind = vi.fn();
    const controller = new BrowserBackendController({
      initialKind: 'external', externalBackend: external,
      createRsbBackend: () => fakeBackend('rsb-webview'), persistKind, logger: fakeLogger(),
    });
    const first = controller.setKind('rsb-webview');
    await vi.waitFor(() => expect(external.dispose).toHaveBeenCalledOnce());
    const second = controller.setKind('external');
    expect(persistKind.mock.calls).toEqual([['rsb-webview']]);
    release();
    await Promise.all([first, second]);
    expect(persistKind.mock.calls).toEqual([['rsb-webview'], ['external']]);
    expect(controller.kind).toBe('external');
  });

  it('creates a fresh embedded backend when switching away and back', async () => {
    const external = fakeBackend('external');
    const embedded: ReturnType<typeof fakeBackend>[] = [];
    const controller = new BrowserBackendController({
      initialKind: 'external',
      externalBackend: external,
      createRsbBackend: () => {
        const backend = fakeBackend('rsb-webview');
        embedded.push(backend);
        return backend;
      },
      logger: fakeLogger(),
    });

    await controller.setKind('rsb-webview');
    await controller.setKind('external');
    await controller.setKind('rsb-webview');
    const status = await controller.call({ action: 'status' });

    expect(embedded).toHaveLength(2);
    expect(embedded[0]?.dispose).toHaveBeenCalledOnce();
    expect(embedded[1]?.dispose).not.toHaveBeenCalled();
    expect(status).toMatchObject({ ok: true, data: { kind: 'rsb-webview' } });
  });

  it('recovery replaces a terminal embedded instance and reconnects calls', async () => {
    const embedded: ReturnType<typeof fakeBackend>[] = [];
    const controller = new BrowserBackendController({
      initialKind: 'rsb-webview',
      externalBackend: fakeBackend('external'),
      createRsbBackend: () => {
        const backend = fakeBackend('rsb-webview');
        embedded.push(backend);
        return backend;
      },
      logger: fakeLogger(),
    });

    await expect(controller.restartEmbedded()).resolves.toBe(true);
    const status = await controller.call({ action: 'status' });

    expect(embedded).toHaveLength(2);
    expect(embedded[0]?.dispose).toHaveBeenCalledOnce();
    expect(status.ok).toBe(true);
    expect(embedded[1]?.call).toHaveBeenCalledWith({ action: 'status' });
  });

  it('does not reinterpret recovery as an external-browser restart', async () => {
    const external = fakeBackend('external');
    const controller = new BrowserBackendController({
      initialKind: 'external',
      externalBackend: external,
      createRsbBackend: () => fakeBackend('rsb-webview'),
      logger: fakeLogger(),
    });

    await expect(controller.restartEmbedded()).resolves.toBe(false);
    expect(external.dispose).not.toHaveBeenCalled();
  });

  it('routes a health handshake to the active replacement generation', async () => {
    const first = fakeBackend('rsb-webview');
    const second = fakeBackend('rsb-webview');
    first.probeControl = vi.fn(async () => undefined);
    second.probeControl = vi.fn(async () => undefined);
    const embedded = [first, second];
    const controller = new BrowserBackendController({
      initialKind: 'rsb-webview',
      externalBackend: fakeBackend('external'),
      createRsbBackend: () => embedded.shift()!,
      logger: fakeLogger(),
    });

    await controller.restartEmbedded();
    await controller.probeActiveControl();

    expect(first.probeControl).not.toHaveBeenCalled();
    expect(second.probeControl).toHaveBeenCalledOnce();
  });
});

describe('resolveBackendProfile', () => {
  it('never substitutes the managed profile for the user browser backend', () => {
    const managed = vi.fn(() => 'Cindy-real');
    expect(resolveBackendProfile('user-browser', undefined, managed)).toBeUndefined();
    expect(resolveBackendProfile('user-browser', 'abc12345', managed)).toBe('abc12345');
    expect(managed).not.toHaveBeenCalled();
    expect(resolveBackendProfile('external', undefined, managed)).toBe('Cindy-real');
    expect(resolveBackendProfile('rsb-webview', 'ignored', managed)).toBe('rsb');
  });
});
