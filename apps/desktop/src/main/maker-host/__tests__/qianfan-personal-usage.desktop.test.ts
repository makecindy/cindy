import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn<() => Promise<Response>>(),
  clear: vi.fn(async () => {}),
  fromPartition: vi.fn(),
  redirect: vi.fn<(event: { preventDefault(): void }, url: string) => void>(),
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
    });
    async loadURL(url: string) {
      this.url = url;
      this.webContents.emit('did-finish-load');
      mocks.redirect.mockImplementation((event, target) => { this.webContents.emit('will-redirect', event, target); });
    }
    show() { this.visible = true; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  mocks.fromPartition.mockImplementation(() => ({
    fetch: mocks.fetch, clearStorageData: mocks.clear,
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), on: vi.fn(),
  }));
  return { BrowserWindow: LoginWindow, session: { fromPartition: mocks.fromPartition } };
});
vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));

import { createQianfanPersonalUsageAdapter } from '../qianfan-personal-usage.desktop.js';

function quotaResponse() {
  return Response.json({ success: true, result: { items: [{
    resourceStatus: 'Running', billingMode: 'credit', usedCredits: '5.25', totalCredits: '20.00',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), apiKey: 'test-redaction-placeholder-token',
  }] } });
}

afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); mocks.fetch.mockReset(); });

describe('Qianfan console authorization', () => {
  it('only creates a session after opt-in, returns a sanitized cached snapshot and isolates provider and owner', async () => {
    let owner = 'first';
    const adapter = createQianfanPersonalUsageAdapter(() => owner);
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
    const adapter = createQianfanPersonalUsageAdapter(() => 'first');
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
    const adapter = createQianfanPersonalUsageAdapter(() => 'first');
    mocks.fetch.mockResolvedValueOnce(quotaResponse()).mockResolvedValueOnce(new Response(null, { status: 302 }));
    await expect(adapter.connect('first', 'a')).resolves.toMatchObject({ status: 'ready' });
    vi.setSystemTime(Date.now() + 20_000);
    await expect(adapter.read('first', 'a', true)).resolves.toEqual({ status: 'unavailable', error: 'auth' });
    await expect(adapter.read('first', 'a', false)).resolves.toMatchObject({ error: 'no-credentials' });
    expect(mocks.clear).toHaveBeenCalledTimes(1);
  });
});
