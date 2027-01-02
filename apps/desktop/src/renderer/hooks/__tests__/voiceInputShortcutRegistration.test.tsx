// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import * as voice from '../useVoiceInputSettings';

describe('voice shortcut registration', () => {
  let setGlobalShortcut: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    setGlobalShortcut = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('electronAPI', { platform: 'darwin', voiceInput: { setGlobalShortcut } });
    await voice.suspendVoiceInputGlobalShortcut();
    setGlobalShortcut.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const mount = async () => {
    const { unmount } = renderHook(() => voice.useVoiceInputSettings());
    await act(async () => {});
    unmount();
  };

  it('registers once however many inputs open', async () => {
    for (let index = 0; index < 5; index += 1) await mount();
    expect(setGlobalShortcut).toHaveBeenCalledTimes(1);
  });

  it('waits ten minutes before retrying a shortcut another app holds', async () => {
    setGlobalShortcut.mockResolvedValue({ ok: false, error: 'in use' });
    await mount();
    await mount();
    expect(setGlobalShortcut).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10 * 60_000);
    await mount();
    expect(setGlobalShortcut).toHaveBeenCalledTimes(2);
  });

  it('registers again after a suspension and on every explicit request', async () => {
    await mount();
    await voice.suspendVoiceInputGlobalShortcut();
    await mount();
    expect(setGlobalShortcut).toHaveBeenCalledTimes(3);
    await voice.syncVoiceInputGlobalShortcut(voice.getVoiceInputSettings().shortcut);
    expect(setGlobalShortcut).toHaveBeenCalledTimes(4);
  });
});
