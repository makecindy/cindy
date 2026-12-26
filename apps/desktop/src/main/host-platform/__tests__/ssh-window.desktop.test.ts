import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  dialog: vi.fn(),
  password: vi.fn(),
  shown: vi.fn(),
  destroyed: vi.fn(),
  hidden: vi.fn(),
  ready: vi.fn(),
  reset: vi.fn(async () => undefined),
  constructed: vi.fn(),
  isolated: vi.fn(),
  window: vi.fn<(window: { hide(): void; show(): void; emit(event: string): boolean }) => void>(),
}));
vi.mock('electron', () => ({
  dialog: { showMessageBox: native.dialog },
  BrowserWindow: class extends EventEmitter {
    constructor(options: unknown) {
      super();
      native.constructed(options);
      native.window(this);
    }
    visible = false;
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), {
      session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} },
      setWindowOpenHandler() {},
      isDestroyed: () => this.destroyed,
      executeJavaScriptInIsolatedWorld: (_world: number, [{ code }]: { code: string }[]) => {
        if (code === 'globalThis.sshPrompt?.answer ?? null') return native.password();
        if (code.startsWith('if (globalThis.sshPrompt?.id')) return native.reset();
        return native.ready(code);
      },
    });
    async loadURL() {}
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isMinimized() { return false; }
    isFullScreen() { return false; }
    setTitle() {}
    focus() {}
    show() { this.visible = true; native.shown(); this.emit('show'); }
    hide() { this.visible = false; native.hidden(); this.emit('hide'); }
    destroy() { this.destroyed = true; native.destroyed(); this.emit('closed'); }
  },
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../lifecycle.js', () => ({ trackIsolatedRenderer: native.isolated }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../mainConfirmation.js', () => ({ confirmInWindow: native.dialog }));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  isTrustedAppRendererWindow: (window: { trusted: boolean } | null) => window?.trusted === true,
}));

import { runSshWindowRequest } from '../ssh-window.desktop.js';

const first = {
  method: 'ssh.hostKey',
  host: '127.0.0.1',
  port: 22,
  fingerprint: 'SHA256:' + 'a'.repeat(43),
  previous: null,
};
const phrase = { method: 'ssh.passphrase', host: '127.0.0.1', port: 22 };

function windowFixture() {
  const contents = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
  const source = Object.assign(new EventEmitter(), { trusted: true, isVisible: () => true,
    isDestroyed: () => false, isMinimized: () => false, webContents: contents });
  return { source, window: source as unknown as BrowserWindow };
}

describe('Host SSH window authorization', () => {
  it('requires a visible trusted window and defaults to declining a fingerprint', async () => {
    const { source, window } = windowFixture();
    native.dialog.mockClear().mockResolvedValue(false);
    const signal = new AbortController().signal;
    await expect(runSshWindowRequest(null, first, signal)).resolves.toBeNull();
    source.trusted = false;
    await expect(runSshWindowRequest(window, first, signal)).resolves.toBeNull();
    expect(native.dialog).not.toHaveBeenCalled();
    source.trusted = true;
    await expect(runSshWindowRequest(window, first, signal)).resolves.toBe(false);
    expect(native.dialog).toHaveBeenCalledWith(
      window,
      expect.objectContaining({
        detail: 'settings.remote.hostKey.firstCheck',
        message: expect.stringContaining(first.fingerprint),
        confirmText: 'settings.remote.hostKey.trustFingerprint',
        cancelText: 'settings.remote.add.cancel',
      }),
      expect.any(AbortSignal),
    );
  });

  it('discards a confirmation after a main frame navigation', async () => {
    const { source, window } = windowFixture();
    let confirm!: (answer: boolean) => void;
    native.dialog.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const pending = runSshWindowRequest(window, { ...first, previous: 'SHA256:' + 'b'.repeat(43) }, new AbortController().signal);
    source.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    confirm(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('does not create a passphrase window for an expired request', async () => {
    const { window } = windowFixture();
    native.constructed.mockClear();
    await expect(runSshWindowRequest(window, phrase, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.constructed).not.toHaveBeenCalled();
  });

  it('creates on demand, waits for each presentation, and reuses the isolated modal without accepting a stale reply', async () => {
    const { source, window } = windowFixture();
    const signal = new AbortController().signal;
    native.constructed.mockClear();
    native.shown.mockClear();
    native.reset.mockResolvedValue(undefined);
    const ready = Promise.withResolvers<boolean>();
    const preparing = Promise.withResolvers<void>();
    native.ready.mockImplementationOnce(() => { preparing.resolve(); return ready.promise; });
    native.destroyed.mockClear();
    native.password.mockResolvedValueOnce('synthetic-passphrase');
    const first = runSshWindowRequest(window, phrase, signal);
    await preparing.promise;
    expect(native.shown).not.toHaveBeenCalled();
    ready.resolve(true);
    await expect(first).resolves.toBe('synthetic-passphrase');
    expect(native.shown).toHaveBeenCalledOnce();
    expect(native.constructed).toHaveBeenLastCalledWith(expect.objectContaining({
      parent: window, modal: true, show: false,
      webPreferences: expect.objectContaining({ sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false }),
    }));
    const modal = native.window.mock.lastCall![0] as unknown as { webContents: unknown };
    expect(native.isolated).toHaveBeenCalledWith(modal.webContents, expect.any(String));
    expect(native.hidden).toHaveBeenCalled();
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<string>();
    native.ready.mockResolvedValueOnce(true);
    native.password.mockImplementationOnce(() => { started.resolve(); return reply.promise; });
    const pending = runSshWindowRequest(window, phrase, signal);
    await started.promise;
    expect(native.constructed).toHaveBeenCalledTimes(1);
    source.emit('closed');
    expect(native.destroyed).toHaveBeenCalledOnce();
    reply.resolve('late-fixture-passphrase');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('hides and resets the passphrase modal when the platform request is cancelled', async () => {
    const { window } = windowFixture();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    native.destroyed.mockClear();
    native.hidden.mockClear();
    native.reset.mockClear().mockResolvedValue(undefined);
    native.ready.mockResolvedValueOnce(true);
    native.password.mockImplementationOnce(() => {
      started.resolve();
      return new Promise(() => undefined);
    });
    const pending = runSshWindowRequest(window, phrase, controller.signal);
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.hidden).toHaveBeenCalled();
    expect(native.reset).toHaveBeenCalled();
    expect(native.destroyed).not.toHaveBeenCalled();
  });

  it('keeps the passphrase pending across a native child hide and restore', async () => {
    const { window } = windowFixture();
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<string>();
    native.ready.mockResolvedValueOnce(true);
    native.password.mockImplementationOnce(() => { started.resolve(); return reply.promise; });
    const pending = runSshWindowRequest(window, phrase, new AbortController().signal);
    await started.promise;
    const [modal] = native.window.mock.lastCall!;
    modal.hide();
    modal.show();
    reply.resolve('fixture-after-restore');
    await expect(pending).resolves.toBe('fixture-after-restore');
  });

  it.each(['hide', 'minimize'])('presents a cold passphrase after a native child %s', async (event) => {
    const { window } = windowFixture();
    const ready = Promise.withResolvers<boolean>();
    const preparing = Promise.withResolvers<void>();
    native.shown.mockClear();
    native.ready.mockImplementationOnce(() => { preparing.resolve(); return ready.promise; });
    native.password.mockResolvedValueOnce('fixture-cold-answer');
    const pending = runSshWindowRequest(window, phrase, new AbortController().signal);
    await preparing.promise;
    const [modal] = native.window.mock.lastCall!;
    modal.emit(event);
    expect(native.shown).not.toHaveBeenCalled();
    ready.resolve(true);
    await expect(pending).resolves.toBe('fixture-cold-answer');
    expect(native.shown).toHaveBeenCalledOnce();
  });

  it('presents queued passphrases in order and skips a cancelled waiter', async () => {
    const { window } = windowFixture();
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<string>();
    native.ready.mockClear().mockResolvedValue(true);
    native.password.mockClear()
      .mockImplementationOnce(() => { started.resolve(); return reply.promise; })
      .mockResolvedValueOnce('second-fixture-answer');
    const initial = runSshWindowRequest(window, phrase, new AbortController().signal);
    await started.promise;
    const cancelled = new AbortController();
    const skipped = runSshWindowRequest(window, { ...phrase, host: '127.0.0.2' }, cancelled.signal);
    const next = runSshWindowRequest(window, { ...phrase, host: '127.0.0.3' }, new AbortController().signal);
    cancelled.abort();
    await expect(skipped).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.ready).toHaveBeenCalledTimes(1);
    reply.resolve('first-fixture-answer');
    await expect(initial).resolves.toBe('first-fixture-answer');
    await expect(next).resolves.toBe('second-fixture-answer');
    expect(native.ready).toHaveBeenCalledTimes(2);
    expect(native.ready).toHaveBeenLastCalledWith(expect.stringContaining('[127.0.0.3]:22'));
  });
});
