// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { VoiceLocalAsrStatus } from '../../../../shared/voiceLocalAsr';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { VoiceOfflineAsrCard } from '../VoiceOfflineAsrCard';

const ALWAYS_LOCAL = 'settings.voiceInput.offlineAsr.alwaysLocal.ariaLabel';
const ENABLED = 'settings.voiceInput.offlineAsr.ariaLabel';
const api = {
  getStatus: vi.fn(),
  downloadModel: vi.fn(),
  cancelDownload: vi.fn(),
  onStatusChanged: vi.fn(() => () => {}),
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin', voiceInput: { localAsr: api } },
  });
});

function renderCard(status: Partial<VoiceLocalAsrStatus>, enabled = true) {
  api.getStatus.mockResolvedValue({ supported: true, modelState: 'missing', downloadedBytes: 0, totalBytes: 1, ...status });
  const onAlwaysLocalChange = vi.fn();
  render(<VoiceOfflineAsrCard enabled={enabled} alwaysLocal onEnabledChange={vi.fn()} onAlwaysLocalChange={onAlwaysLocalChange} />);
  return onAlwaysLocalChange;
}

describe('VoiceOfflineAsrCard', () => {
  it.each(['missing', 'downloading', 'failed', 'ready'] as const)('lets the user turn off local-only recognition while the model is %s', async (modelState) => {
    const onAlwaysLocalChange = renderCard({ modelState });
    const toggle = await screen.findByRole('switch', { name: ALWAYS_LOCAL });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(onAlwaysLocalChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each([
    ['the system is unsupported', { supported: false }, true],
    ['offline recognition is off', { modelState: 'ready' as const }, false],
  ])('hides the option when %s', async (_name, status, enabled) => {
    renderCard(status, enabled);
    if ('supported' in status && status.supported === false) await screen.findByText('settings.voiceInput.offlineAsr.unsupported');
    else await vi.waitFor(() => expect(screen.getByRole('switch', { name: ENABLED }).hasAttribute('disabled')).toBe(false));
    expect(screen.queryByRole('switch', { name: ALWAYS_LOCAL })).toBeNull();
  });
});
