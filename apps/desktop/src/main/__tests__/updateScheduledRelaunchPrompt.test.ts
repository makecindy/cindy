import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const confirmThreeInWindow = vi.fn<
  (window: unknown, options: Record<string, unknown>, signal: AbortSignal) => Promise<'confirm' | 'tertiary' | 'cancel'>
>();
const isMainConfirmationHostReady = vi.fn((window: unknown) => window !== null);
const showLocalDesktopNotification = vi.fn();
const notificationIsSupported = vi.fn(() => true);

vi.mock('electron', () => ({
  Notification: class {
    static isSupported = () => notificationIsSupported();
    constructor(public options: { title: string; body: string }) {}
  },
}));
vi.mock('../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../localDesktopNotification.js', () => ({
  showLocalDesktopNotification: (notification: unknown) => showLocalDesktopNotification(notification),
}));
vi.mock('../mainConfirmation.js', () => ({
  confirmThreeInWindow: (window: unknown, options: Record<string, unknown>, signal: AbortSignal) =>
    confirmThreeInWindow(window, options, signal),
  isMainConfirmationHostReady: (window: unknown) => isMainConfirmationHostReady(window),
}));

const { promptScheduledRelaunch } = await import('../updateScheduledRelaunchPrompt');

function hostWindow(focused: boolean) {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    isFocused: () => focused,
  } as never;
}

function waitForCountdown(): (window: unknown, options: Record<string, unknown>, signal: AbortSignal) => Promise<'cancel'> {
  return (_window, _options, signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve('cancel'), { once: true });
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  confirmThreeInWindow.mockReset();
  isMainConfirmationHostReady.mockClear();
  showLocalDesktopNotification.mockReset();
  notificationIsSupported.mockReset();
  notificationIsSupported.mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('promptScheduledRelaunch', () => {
  it('offers restart now and skip today without a cancel button and always notifies', async () => {
    confirmThreeInWindow.mockResolvedValue('confirm');
    const outcome = await promptScheduledRelaunch({
      window: hostWindow(true),
      countdownMs: 60_000,
      signal: new AbortController().signal,
    });
    expect(outcome).toBe('restart-now');
    expect(confirmThreeInWindow.mock.calls[0]?.[1]).toMatchObject({
      confirmText: 'update.scheduledRelaunch.restartNow',
      tertiaryText: 'update.scheduledRelaunch.skipToday',
      showCancel: false,
      bringToFront: true,
    });
    expect(showLocalDesktopNotification).toHaveBeenCalledOnce();
  });

  it('skips today only when the user chooses it', async () => {
    confirmThreeInWindow.mockResolvedValue('tertiary');
    await expect(promptScheduledRelaunch({
      window: hostWindow(true),
      countdownMs: 60_000,
      signal: new AbortController().signal,
    })).resolves.toBe('skip-today');
  });

  it('restarts when nobody answers before the countdown ends', async () => {
    confirmThreeInWindow.mockImplementation(waitForCountdown());
    const pending = promptScheduledRelaunch({
      window: hostWindow(false),
      countdownMs: 60_000,
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(59_999);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe('countdown-elapsed');
    expect(showLocalDesktopNotification).toHaveBeenCalledOnce();
  });

  it('keeps counting down when the dialog disappears early, such as a closed window', async () => {
    confirmThreeInWindow.mockResolvedValue('cancel');
    const pending = promptScheduledRelaunch({
      window: hostWindow(true),
      countdownMs: 60_000,
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toBe('countdown-elapsed');
  });

  it('falls back to a notification and the countdown without a window', async () => {
    const pending = promptScheduledRelaunch({
      window: null,
      countdownMs: 60_000,
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(pending).resolves.toBe('countdown-elapsed');
    expect(confirmThreeInWindow).not.toHaveBeenCalled();
    expect(showLocalDesktopNotification).toHaveBeenCalledOnce();
  });

  it('reports aborted when the switch is turned off during the countdown', async () => {
    confirmThreeInWindow.mockImplementation(waitForCountdown());
    const controller = new AbortController();
    const pending = promptScheduledRelaunch({ window: hostWindow(true), countdownMs: 60_000, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(10_000);
    controller.abort();
    await expect(pending).resolves.toBe('aborted');
  });
});
