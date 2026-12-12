// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { AppPreferenceControlBridge } from '../../../../shared/appPreferenceControl';
import type { WebSearchSettingsWire } from '../../../../shared/webSearchEngine';
import { WebSearchEngineRow } from '../WebSearchEngineRow';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
afterEach(cleanup);

type SettingsListener = Parameters<AppPreferenceControlBridge['onSettingsChanged']>[0];
const wire = (patch: Partial<WebSearchSettingsWire> = {}): WebSearchSettingsWire => ({
  engine: 'bing', customUrlTemplate: '', isCustomized: false, defaultEngine: 'bing', ...patch,
});

function mount(getSettings: () => Promise<WebSearchSettingsWire>, platform = 'win32') {
  setDataOwnerGeneration('web-search-fixture', 3);
  const listeners = new Set<SettingsListener>();
  const setSettings = vi.fn(async (patch: Partial<WebSearchSettingsWire>) => wire(patch));
  Object.assign(window, { electronAPI: {
    platform,
    webSearch: { getSettings: vi.fn(getSettings), setSettings, resetSettings: vi.fn(async () => wire()) },
    appPreferenceControl: {
      onSettingsChanged: (listener: SettingsListener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  } });
  render(<WebSearchEngineRow />);
  const changed = () => listeners.forEach(listener => listener({
    section: 'web-search', ownerStamp: { dataOwnerId: 'web-search-fixture', ownerGeneration: 3 },
  }));
  return { changed, setSettings, getSettings: window.electronAPI.webSearch.getSettings as ReturnType<typeof vi.fn> };
}

const templateInput = () => screen.getByRole('textbox', { name: 'settings.webSearch.custom.ariaLabel' }) as HTMLInputElement;

it('re-reads the setting after an app-settings change for web-search', async () => {
  let current = wire();
  const { changed, getSettings } = mount(async () => current);
  await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('textbox')).toBeNull();

  current = wire({ engine: 'custom', customUrlTemplate: 'https://s.example/?q=%s', isCustomized: true });
  act(changed);
  await waitFor(() => expect(templateInput().value).toBe('https://s.example/?q=%s'));
  expect(getSettings).toHaveBeenCalledTimes(2);
});

it('keeps an unsaved draft when the setting changes underneath it', async () => {
  let current = wire({ engine: 'custom', customUrlTemplate: 'https://a.example/?q=%s', isCustomized: true });
  const { changed, getSettings } = mount(async () => current);
  await waitFor(() => expect(templateInput().value).toBe('https://a.example/?q=%s'));
  fireEvent.change(templateInput(), { target: { value: 'https://draft.example/?q=%s' } });

  current = wire({ engine: 'custom', customUrlTemplate: 'https://b.example/?q=%s', isCustomized: true });
  act(changed);
  await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(2));
  expect(templateInput().value).toBe('https://draft.example/?q=%s');
});

it('reopens a preserved draft instead of saving the old template when Custom is chosen again', async () => {
  let current = wire({ engine: 'custom', customUrlTemplate: 'https://a.example/?q=%s', isCustomized: true });
  const { changed, getSettings, setSettings } = mount(async () => current);
  await waitFor(() => expect(templateInput().value).toBe('https://a.example/?q=%s'));
  fireEvent.change(templateInput(), { target: { value: 'https://draft.example/?q=%s' } });

  current = wire({ engine: 'google', customUrlTemplate: 'https://a.example/?q=%s', isCustomized: true });
  act(changed);
  await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());

  Element.prototype.scrollIntoView = vi.fn();
  fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: 'settings.webSearch.options.custom' }));
  expect(templateInput().value).toBe('https://draft.example/?q=%s');
  expect(setSettings).not.toHaveBeenCalled();
});

it('rejects an unsafe custom template without saving it', async () => {
  const { setSettings } = mount(async () => wire({ engine: 'custom', customUrlTemplate: 'https://a.example/?q=%s', isCustomized: true }));
  await waitFor(() => expect(templateInput().value).toBe('https://a.example/?q=%s'));
  fireEvent.change(templateInput(), { target: { value: 'javascript:alert(1)//%s' } });
  fireEvent.click(screen.getByRole('button', { name: 'settings.webSearch.custom.save' }));
  expect(await screen.findByText('settings.webSearch.custom.errors.unsupported-protocol')).toBeTruthy();
  expect(setSettings).not.toHaveBeenCalled();
});

it('is not shown on macOS, where the selection menu offers Look Up instead', () => {
  const { getSettings } = mount(async () => wire(), 'darwin');
  expect(screen.queryByText('settings.webSearch.label')).toBeNull();
  expect(getSettings).not.toHaveBeenCalled();
});
