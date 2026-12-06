import { EventEmitter } from 'node:events';
import type { BrowserWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  dialog: vi.fn(),
  password: vi.fn(),
  shown: vi.fn(),
  destroyed: vi.fn(),
}));
vi.mock('electron', () => ({
  dialog: { showMessageBox: native.dialog },
  BrowserWindow: class extends EventEmitter {
    constructor(options: unknown) {
      super();
      native.shown(options);
    }
    webContents = Object.assign(new EventEmitter(), {
      session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} },
      setWindowOpenHandler() {},
      executeJavaScriptInIsolatedWorld: native.password,
    });
    async loadURL() {}
    isDestroyed() { return false; }
    show() {}
    destroy() { native.destroyed(); this.emit('closed'); }
  },
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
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
  const source = Object.assign(new EventEmitter(), { trusted: true, isVisible: () => true, webContents: contents });
  return { source, window: source as unknown as BrowserWindow };
}

// Unit: exercise the production Main adapter with native widgets replaced.
// Minimal failures are a single decision with no parent, then an answer after navigation.
describe('Host SSH window authorization', () => {
  it('requires a visible trusted window and defaults to declining a fingerprint', async () => {
    const { source, window } = windowFixture();
    native.dialog.mockClear().mockResolvedValue({ response: 0 });
    const signal = new AbortController().signal;
    await expect(runSshWindowRequest(null, first, signal)).resolves.toBeNull();
    source.trusted = false;
    await expect(runSshWindowRequest(window, first, signal)).resolves.toBeNull();
    expect(native.dialog).not.toHaveBeenCalled();
    source.trusted = true;
    await expect(runSshWindowRequest(window, first, signal)).resolves.toBe(false);
    expect(native.dialog).toHaveBeenCalledWith(window, expect.objectContaining({
      defaultId: 0, cancelId: 0,
      detail: 'settings.remote.hostKey.firstCheck',
      message: expect.stringContaining(first.fingerprint),
    }));
  });

  it('discards a native confirmation after a main frame navigation', async () => {
    const { source, window } = windowFixture();
    let confirm!: (answer: { response: number }) => void;
    native.dialog.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const pending = runSshWindowRequest(window, { ...first, previous: 'SHA256:' + 'b'.repeat(43) }, new AbortController().signal);
    source.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    confirm({ response: 1 });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('takes a passphrase in an isolated modal and discards a reply when the window is closed', async () => {
    const { source, window } = windowFixture();
    const signal = new AbortController().signal;
    native.password.mockResolvedValueOnce('synthetic-passphrase');
    await expect(runSshWindowRequest(window, phrase, signal)).resolves.toBe('synthetic-passphrase');
    expect(native.shown).toHaveBeenLastCalledWith(expect.objectContaining({
      parent: window, modal: true, show: false,
      webPreferences: expect.objectContaining({ sandbox: true, nodeIntegration: false, devTools: false }),
    }));
    expect(native.destroyed).toHaveBeenCalled();
    let reply!: (answer: string) => void;
    native.password.mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    const pending = runSshWindowRequest(window, phrase, signal);
    await Promise.resolve();
    source.emit('closed');
    reply('late-fixture-passphrase');
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('destroys the passphrase modal when the platform request is cancelled', async () => {
    const { window } = windowFixture();
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    native.destroyed.mockClear();
    native.password.mockImplementationOnce(() => {
      started.resolve();
      return new Promise(() => undefined);
    });
    const pending = runSshWindowRequest(window, phrase, controller.signal);
    await started.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(native.destroyed).toHaveBeenCalled();
  });
});
