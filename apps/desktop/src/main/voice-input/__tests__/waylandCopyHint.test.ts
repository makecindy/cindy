import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const created: Array<{ options: Record<string, unknown>; close: ReturnType<typeof vi.fn> }> = [];
  const state = { supported: true };
  class FakeNotification {
    static isSupported = vi.fn(() => state.supported);
    close = vi.fn();
    constructor(public options: Record<string, unknown>) {
      created.push(this as unknown as { options: Record<string, unknown>; close: ReturnType<typeof vi.fn> });
    }
  }
  const showLocal = vi.fn((_notification: unknown, _onRelease?: () => void) => true);
  return { created, state, FakeNotification, showLocal };
});

vi.mock('electron', () => ({ Notification: mocks.FakeNotification }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../localDesktopNotification.js', () => ({
  showLocalDesktopNotification: mocks.showLocal,
}));

import {
  dismissWaylandCopiedToClipboardHint,
  showWaylandCopiedToClipboardHint,
  WAYLAND_COPY_HINT_CLOSE_MS,
} from '../waylandCopyHint.js';

describe('showWaylandCopiedToClipboardHint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.created.length = 0;
    mocks.state.supported = true;
    mocks.showLocal.mockClear();
  });
  afterEach(() => {
    dismissWaylandCopiedToClipboardHint();
    vi.useRealTimers();
  });

  it('shows a silent Ctrl+V hint and closes it after a short delay', () => {
    expect(showWaylandCopiedToClipboardHint()).toBe(true);
    expect(mocks.created).toHaveLength(1);
    expect(mocks.created[0]!.options).toEqual({
      title: 'voiceInputOverlay.status.copiedToClipboard',
      body: 'voiceInputOverlay.pasteErrors.copiedToClipboard',
      silent: true,
    });
    expect(mocks.showLocal).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(WAYLAND_COPY_HINT_CLOSE_MS);
    expect(mocks.created[0]!.close).toHaveBeenCalledOnce();
  });

  it('replaces the previous hint instead of stacking notifications', () => {
    showWaylandCopiedToClipboardHint();
    showWaylandCopiedToClipboardHint();
    expect(mocks.created).toHaveLength(2);
    expect(mocks.created[0]!.close).toHaveBeenCalledOnce();
    expect(mocks.created[1]!.close).not.toHaveBeenCalled();
  });

  it('skips the hint when desktop notifications are unsupported or suppressed', () => {
    mocks.state.supported = false;
    expect(showWaylandCopiedToClipboardHint()).toBe(false);
    expect(mocks.created).toHaveLength(0);

    mocks.state.supported = true;
    mocks.showLocal.mockImplementationOnce(() => false);
    expect(showWaylandCopiedToClipboardHint()).toBe(false);
    expect(mocks.created[0]!.close).toHaveBeenCalledOnce();
  });
});
