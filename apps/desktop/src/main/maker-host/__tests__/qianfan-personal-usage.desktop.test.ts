import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn<() => Promise<Response>>(),
  clear: vi.fn(async () => {}),
  fromPartition: vi.fn(),
  redirect: vi.fn<(event: { preventDefault(): void }, url: string) => void>(),
  crash: vi.fn<() => void>(),
  completeLoad: vi.fn<() => void>(),
  deferLoad: false,
  shown: vi.fn(),
  destroyed: vi.fn(),
  trackIsolatedRenderer: vi.fn(),
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  class LoginWindow extends EventEmitter {
    visible = false;
    destroyed = false;
    url = '';
    webContents = Object.assign(new EventEmitter(), {
      getURL: () => this.url,
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => this.destroyed,
    });
    async loadURL(url: string) {
      this.url = url;
      mocks.completeLoad.mockImplementation(() => this.webContents.emit('did-finish-load'));
      if (!mocks.deferLoad) mocks.completeLoad();
      mocks.redirect.mockImplementation((event, target) => { this.webContents.emit('will-redirect', event, target); });
      mocks.crash.mockImplementation(() => { this.webContents.emit('render-process-gone', {}, { reason: 'crashed' }); });
    }
    show() { this.visible = true; mocks.shown(); }
    hide() { this.visible = false; }
    focus() {}
    isMinimized() { return false; }
    setTitle() {}
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; mocks.destroyed(); this.emit('closed'); }
  }
  mocks.fromPartition.mockImplementation(() => ({
    fetch: mocks.fetch, clearStorageData: mocks.clear,
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), on: vi.fn(),
  }));
  return { BrowserWindow: LoginWindow, session: { fromPartition: mocks.fromPartition } };
});
vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn(), trackIsolatedRenderer: mocks.trackIsolatedRenderer }));

import { createQianfanPersonalUsageAdapter } from '../qianfan-personal-usage.desktop.js';

function quotaResponse() {
  return Response.json({ success: true, result: { items: [{
    resourceStatus: 'Running', billingMode: 'credit', usedCredits: '5.25', totalCredits: '20.00',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), apiKey: 'test-redaction-placeholder-token',
  }] } });
}

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); mocks.fetch.mockReset(); mocks.deferLoad = false; });

describe('Qianfan console authorization', () => {
  it('keeps a slow login alive past the auxiliary window readiness timeout', async () => {
    vi.useFakeTimers();
    mocks.deferLoad = true;
    mocks.fetch.mockResolvedValueOnce(quotaResponse());
    const adapter = createQianfanPersonalUsageAdapter(() => 'owner', () => true);
    const connecting = adapter.connect('owner', 'a');
    await vi.advanceTimersByTimeAsync(6000);
    expect(mocks.destroyed).not.toHaveBeenCalled();
    expect(mocks.shown).not.toHaveBeenCalled();
    mocks.completeLoad();
    await expect(connecting).resolves.toMatchObject({ status: 'ready' });
    expect(mocks.shown).toHaveBeenCalledOnce();
    await adapter.clear();
  });

  it('cleans up exactly once when the login deadline expires and allows retry', async () => {
    vi.useFakeTimers();
    mocks.deferLoad = true;
    const adapter = createQianfanPersonalUsageAdapter(() => 'owner', () => true);
    const connecting = adapter.connect('owner', 'a');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(connecting).resolves.toMatchObject({ status: 'unavailable', error: 'auth' });
    expect(mocks.destroyed).toHaveBeenCalledOnce();
    expect(mocks.clear).toHaveBeenCalledOnce();
    expect(mocks.fromPartition).toHaveBeenCalledOnce();
    mocks.deferLoad = false;
    mocks.fetch.mockResolvedValueOnce(quotaResponse());
    await expect(adapter.connect('owner', 'a')).resolves.toMatchObject({ status: 'ready' });
    await adapter.clear();
  });

  it('cleans a deleted or ineligible binding before connecting another provider', async () => {
    let eligible = 'old';
    const adapter = createQianfanPersonalUsageAdapter(() => 'owner', id => id === eligible);
    mocks.fetch.mockImplementation(async () => quotaResponse());
    await expect(adapter.connect('owner', 'old')).resolves.toMatchObject({ status: 'ready' });
    eligible = 'new';
    await expect(adapter.connect('owner', 'new')).resolves.toMatchObject({ status: 'ready' });
    expect(mocks.clear).toHaveBeenCalledTimes(1);
    expect(mocks.fromPartition).toHaveBeenCalledTimes(2);
    await adapter.clear();
  });

  it('cancels an oversized streamed response before parsing', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(64 * 1024 + 1)); }, cancel,
    });
    const adapter = createQianfanPersonalUsageAdapter(() => 'owner', () => true);
    mocks.fetch.mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'application/json' } }));
    await expect(adapter.connect('owner', 'a')).resolves.toMatchObject({ status: 'unavailable', error: 'invalid-response' });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('tracks the login renderer as isolated and allows a fresh attempt after a crash', async () => {
    const adapter = createQianfanPersonalUsageAdapter(() => 'owner', () => true);
    mocks.fetch.mockImplementationOnce(() => new Promise(() => {})).mockResolvedValueOnce(quotaResponse());
    const first = adapter.connect('owner', 'a');
    expect(mocks.trackIsolatedRenderer).toHaveBeenCalledOnce();
    mocks.crash();
    await expect(first).resolves.toMatchObject({ status: 'unavailable', error: 'network' });
    await expect(adapter.connect('owner', 'a')).resolves.toMatchObject({ status: 'ready' });
    await adapter.clear();
  });
  it('only creates a session after opt-in, returns a sanitized cached snapshot and isolates provider and owner', async () => {
    let owner = 'first';
    const adapter = createQianfanPersonalUsageAdapter(() => owner, () => true);
    await expect(adapter.read(owner, 'a', false)).resolves.toMatchObject({ error: 'no-credentials' });
    expect(mocks.fromPartition).not.toHaveBeenCalled();
    mocks.fetch.mockResolvedValueOnce(quotaResponse());
    await expect(adapter.connect(owner, 'a')).resolves.toMatchObject({ status: 'ready', snapshot: { unit: 'credits', used: 5.25, total: 20 } });
    expect(mocks.fromPartition).toHaveBeenCalledWith(expect.stringMatching(/^qianfan-personal-/), { cache: false });
    expect(mocks.fetch).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/console\.bce\.baidu\.com\//), expect.objectContaining({ redirect: 'manual', credentials: 'include' }));
    await expect(adapter.read(owner, 'a', false)).resolves.toMatchObject({ status: 'ready' });
    await expect(adapter.read(owner, 'b', false)).resolves.toMatchObject({ error: 'no-credentials' });
    owner = 'second';
    await expect(adapter.read(owner, 'a', false)).resolves.toMatchObject({ error: 'no-credentials' });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    await adapter.clear();
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });

  it('blocks untrusted navigation and discards a late result after disconnect', async () => {
    let reply: (response: Response) => void = () => {};
    mocks.fetch.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const adapter = createQianfanPersonalUsageAdapter(() => 'first', () => true);
    const connecting = adapter.connect('first', 'a');
    const preventDefault = vi.fn();
    mocks.redirect({ preventDefault }, 'https://example.com/');
    expect(preventDefault).toHaveBeenCalledTimes(1);
    await adapter.disconnect('first', 'a');
    reply(quotaResponse());
    await expect(connecting).resolves.toMatchObject({ error: 'no-credentials' });
    await expect(adapter.read('first', 'a', false)).resolves.toMatchObject({ error: 'no-credentials' });
  });

  it('treats a login redirect on refresh as reconnection, not a zero balance', async () => {
    vi.useFakeTimers();
    const adapter = createQianfanPersonalUsageAdapter(() => 'first', () => true);
    mocks.fetch.mockResolvedValueOnce(quotaResponse()).mockResolvedValueOnce(new Response(null, { status: 302 }));
    await expect(adapter.connect('first', 'a')).resolves.toMatchObject({ status: 'ready' });
    vi.setSystemTime(Date.now() + 20_000);
    await expect(adapter.read('first', 'a', true)).resolves.toEqual({ status: 'unavailable', error: 'auth' });
    await expect(adapter.read('first', 'a', false)).resolves.toMatchObject({ error: 'no-credentials' });
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });
});
