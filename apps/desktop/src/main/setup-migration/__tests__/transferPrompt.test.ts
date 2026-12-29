import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  confirmInWindow: vi.fn(),
  isMainConfirmationHostWindow: vi.fn(),
  showMessageBox: vi.fn(),
  showLocalDesktopNotification: vi.fn(),
  isPrivacyActive: vi.fn(() => false),
  notificationSupported: vi.fn(() => true),
  notifications: [] as unknown[],
}));

vi.mock('electron', () => ({
  dialog: { showMessageBox: mocks.showMessageBox },
  Notification: class {
    static isSupported() {
      return mocks.notificationSupported();
    }
    constructor(readonly options: unknown) {
      mocks.notifications.push(options);
    }
  },
}));

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../localDesktopNotification.js', () => ({
  showLocalDesktopNotification: mocks.showLocalDesktopNotification,
}));
vi.mock('../../mainConfirmation.js', () => ({
  confirmInWindow: mocks.confirmInWindow,
  isMainConfirmationHostWindow: mocks.isMainConfirmationHostWindow,
}));
vi.mock('../../remote-desktop/privacyScreenPresence.js', () => ({
  isLocalPrivacyScreenActive: mocks.isPrivacyActive,
}));

import { confirmSetupTransfer } from '../transferPrompt.js';

const promptFixture = {
  requester: 'MacBook Pro',
  code: '123456',
  secrets: ['OpenAI'],
  ssh: { hosts: ['prod-1'], fingerprint: 'SHA256:abc' },
  skills: ['demo-skill'],
};

function makeWindow(focused = false) {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    isFocused: () => focused,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
  } as unknown as BrowserWindow;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.notifications.length = 0;
  mocks.isPrivacyActive.mockReturnValue(false);
  mocks.notificationSupported.mockReturnValue(true);
  mocks.isMainConfirmationHostWindow.mockReturnValue(true);
  mocks.confirmInWindow.mockResolvedValue(true);
  mocks.showMessageBox.mockResolvedValue({ response: 1 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('confirmSetupTransfer', () => {
  it('uses unified confirmInWindow with bringToFront and desktop notification when unfocused', async () => {
    const win = makeWindow(false);
    expect(await confirmSetupTransfer(promptFixture, 30_000, win)).toBe(true);
    expect(mocks.showLocalDesktopNotification).toHaveBeenCalledOnce();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
    expect(mocks.confirmInWindow).toHaveBeenCalledWith(
      win,
      expect.objectContaining({
        title: 'setupMigration.transfer.prompt.title',
        confirmText: 'setupMigration.transfer.prompt.allow',
        cancelText: 'setupMigration.transfer.prompt.deny',
        confirmVariant: 'destructive',
        bringToFront: true,
        timeoutMs: 30_000,
      }),
      expect.any(AbortSignal),
    );
  });

  it('fails closed when a live window is not a trusted confirmation host', async () => {
    mocks.isMainConfirmationHostWindow.mockReturnValue(false);
    expect(await confirmSetupTransfer(promptFixture, 30_000, makeWindow(true))).toBe(false);
    expect(mocks.confirmInWindow).not.toHaveBeenCalled();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });

  it('preserves windowless fallback and timeout abort semantics when no window is open', async () => {
    vi.useFakeTimers();
    let capturedSignal: AbortSignal | undefined;
    mocks.showMessageBox.mockImplementationOnce(
      (opts: { signal?: AbortSignal }) =>
        new Promise((resolve) => {
          capturedSignal = opts.signal;
          opts.signal?.addEventListener('abort', () => resolve({ response: 1 }), { once: true });
        }),
    );

    const pending = confirmSetupTransfer(promptFixture, 5_000, null);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBe(false);
    expect(capturedSignal?.aborted).toBe(true);
    expect(mocks.confirmInWindow).not.toHaveBeenCalled();
    expect(mocks.showLocalDesktopNotification).toHaveBeenCalledOnce();
  });

  it('aborts an active in-window confirmation immediately when the external signal cancels it', async () => {
    let capturedSignal: AbortSignal | undefined;
    mocks.confirmInWindow.mockImplementationOnce(
      (_win: BrowserWindow, _opts: unknown, signal?: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          capturedSignal = signal;
          signal?.addEventListener('abort', () => resolve(false), { once: true });
        }),
    );

    const external = new AbortController();
    const pending = confirmSetupTransfer(promptFixture, 30_000, makeWindow(true), external.signal);
    await Promise.resolve();
    expect(capturedSignal?.aborted).toBe(false);
    external.abort();
    expect(await pending).toBe(false);
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('returns false immediately without showing a prompt when the external signal is already aborted', async () => {
    const external = new AbortController();
    external.abort();
    expect(await confirmSetupTransfer(promptFixture, 30_000, makeWindow(true), external.signal)).toBe(false);
    expect(mocks.confirmInWindow).not.toHaveBeenCalled();
    expect(mocks.showMessageBox).not.toHaveBeenCalled();
  });
});
