/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';

import { TAB_IDS } from '@/lib/tabLabels';
import en from '../../../i18n/locales/en/common.json';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import { buildSettingsSearchDocuments, searchSettings } from '../settingsSearchCatalog';
import { OutboundProxyBypassSection } from '../OutboundProxyBypassSection';

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: toastMock }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('OutboundProxyBypassSection', () => {
  const bypassGet = vi.fn();
  const bypassSet = vi.fn();
  const bypassReset = vi.fn();
  const originalElectronAPI = window.electronAPI;

  beforeEach(() => {
    bypassGet.mockReset();
    bypassSet.mockReset();
    bypassReset.mockReset();
    toastMock.error.mockReset();
    window.electronAPI = {
      maker: {
        outboundProxyBypassGet: bypassGet,
        outboundProxyBypassSet: bypassSet,
        outboundProxyBypassReset: bypassReset,
      },
    } as unknown as typeof window.electronAPI;
  });

  afterEach(() => {
    window.electronAPI = originalElectronAPI;
  });

  it('loads saved domains, saves normalized values, and resets to default', async () => {
    bypassGet.mockResolvedValue({ domains: '', isCustomized: false, defaultDomains: '' });
    bypassSet.mockResolvedValue({
      domains: 'chatgpt.com, .openai.com',
      isCustomized: true,
      defaultDomains: '',
      effective: 'immediate',
    });
    bypassReset.mockResolvedValue({
      domains: '',
      isCustomized: false,
      defaultDomains: '',
      effective: 'immediate',
    });

    render(<OutboundProxyBypassSection />);

    const input = await screen.findByPlaceholderText('settings.network.proxyBypass.placeholder') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    expect(input.value).toBe('');

    const saveButton = screen.getByRole('button', { name: 'settings.network.proxyBypass.save' }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);

    fireEvent.change(input, { target: { value: 'ChatGPT.com, *.openai.com' } });
    expect(saveButton.disabled).toBe(false);

    fireEvent.click(saveButton);
    await waitFor(() => expect(bypassSet).toHaveBeenCalledWith('ChatGPT.com, *.openai.com'));
    await waitFor(() => expect(input.value).toBe('chatgpt.com, .openai.com'));

    const resetButton = await screen.findByRole('button', { name: 'settings.defaults.restore' });
    fireEvent.click(resetButton);
    await waitFor(() => expect(bypassReset).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('surfaces save errors via toast without losing the user draft', async () => {
    bypassGet.mockResolvedValue({ domains: '', isCustomized: false, defaultDomains: '' });
    bypassSet.mockRejectedValue(new Error('profile held'));

    render(<OutboundProxyBypassSection />);

    const input = await screen.findByPlaceholderText('settings.network.proxyBypass.placeholder') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));

    fireEvent.change(input, { target: { value: 'chatgpt.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.network.proxyBypass.save' }));

    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('profile held'));
    expect(input.value).toBe('chatgpt.com');
  });

  it('is discoverable in settings search in English and Chinese and hidden on managed cloud instances', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'zh-CN',
      fallbackLng: 'en',
      resources: { 'zh-CN': { translation: zhCN }, en: { translation: en } },
    });
    const localDocs = buildSettingsSearchDocuments(i18n.t, TAB_IDS, {
      platform: 'darwin',
      region: 'cn',
      mode: 'cloud',
      membershipKind: 'personal',
      managedCloudInstance: false,
    });
    for (const query of ['NO_PROXY', 'proxy bypass', '代理旁路']) {
      expect(
        searchSettings(localDocs, query).some(({ entry }) => entry.id === 'general.outboundProxyBypass'),
        query,
      ).toBe(true);
    }

    const cloudDocs = buildSettingsSearchDocuments(i18n.t, TAB_IDS, {
      platform: 'linux',
      region: 'cn',
      mode: 'cloud',
      membershipKind: 'personal',
      managedCloudInstance: true,
    });
    expect(
      searchSettings(cloudDocs, 'NO_PROXY').some(({ entry }) => entry.id === 'general.outboundProxyBypass'),
    ).toBe(false);
  });
});
