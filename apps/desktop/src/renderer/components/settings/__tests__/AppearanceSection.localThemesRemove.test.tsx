// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { FontSettingsProvider } from '@/hooks/useFontSettings';
import { AppearanceSection } from '../AppearanceSection';
import zhCN from '@/i18n/locales/zh-CN/common.json';

type LocalTheme = {
  id: string;
  name: string;
  type: 'light' | 'dark';
  family?: string;
  colors: Record<string, string>;
  packageSha256?: string;
};

const state = vi.hoisted(() => ({
  familyId: 'cindy',
  setFamily: vi.fn(),
  themes: [] as LocalTheme[],
  nextThemes: null as LocalTheme[] | null,
  listeners: new Set<() => void>(),
  remove: vi.fn(),
  refresh: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const value = key
        .split('.')
        .reduce<unknown>(
          (current, part) =>
            current && typeof current === 'object'
              ? (current as Record<string, unknown>)[part]
              : undefined,
          zhCN,
        );
      return typeof value === 'string'
        ? value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? ''))
        : key;
    },
  }),
}));

vi.mock('@/hooks/useTheme', () => ({
  resolveIsDark: () => false,
  useTheme: () => ({
    theme: 'light',
    setTheme: vi.fn(),
    familyId: state.familyId,
    setFamily: state.setFamily,
    fallbackFromType: null,
  }),
}));

vi.mock('@/hooks/useFontSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useFontSettings')>()),
  useFontSettings: () => ({
    uiFamily: '',
    codeFamily: '',
    uiSize: 14,
    codeSize: 14,
    terminalFamily: '',
    terminalSize: 13,
    setUiFamily: vi.fn(),
    setCodeFamily: vi.fn(),
    setUiSize: vi.fn(),
    setCodeSize: vi.fn(),
    setTerminalFamily: vi.fn(),
    setTerminalSize: vi.fn(),
    resetUiFamily: vi.fn(),
    resetCodeFamily: vi.fn(),
    resetUiSize: vi.fn(),
    resetCodeSize: vi.fn(),
    resetTerminalFamily: vi.fn(),
    resetTerminalSize: vi.fn(),
  }),
}));

vi.mock('@/hooks/useWallpaperSettings', () => ({
  useWallpaperSettings: () => ({
    customizedKeys: [],
    wallpaperId: 'none',
    wallpaperOverlay: 0.2,
    wallpaperMotion: 'static',
    visibility: 0.37,
    setWallpaper: vi.fn(),
    setVisibility: vi.fn(),
    previewVisibility: vi.fn(),
    setBlur: vi.fn(),
    previewBlur: vi.fn(),
    setMotion: vi.fn(),
    resetWallpaper: vi.fn(),
  }),
}));

vi.mock('@/hooks/useSidebarCardMode', () => ({
  useSidebarCardMode: () => ({ mode: 'text', setMode: vi.fn() }),
  useSidebarMainViewMode: () => ({ mode: 'list', setMode: vi.fn() }),
}));

vi.mock('@/lib/liveView', () => ({
  useLiveView: () => ({ available: false, enabled: false, toggle: vi.fn() }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: state.toastSuccess, error: state.toastError },
}));

vi.mock('@/lib/themeCreatorDraft', () => ({ prefillThemeCreatorDraft: vi.fn() }));

vi.mock('@/themes/local-themes', () => ({
  buildCopyFromTheme: vi.fn(),
  getLocalThemes: () => state.themes,
  onLocalThemesChange: (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  },
  refreshLocalThemes: async () => {
    state.refresh();
    if (state.nextThemes) {
      state.themes = state.nextThemes;
      state.nextThemes = null;
    }
    for (const listener of state.listeners) listener();
    return { success: true, themes: [], diagnostics: [] };
  },
}));

vi.mock('../LayoutResetControl', () => ({ LayoutResetControl: () => null }));

function packagedTheme(overrides: Partial<LocalTheme> & Pick<LocalTheme, 'id' | 'type'>): LocalTheme {
  return {
    name: 'Mist',
    family: 'mist',
    colors: {},
    packageSha256: 'a'.repeat(64),
    ...overrides,
  };
}

function renderSettings() {
  render(
    <MemoryRouter>
      <FontSettingsProvider>
        <AppearanceSection />
      </FontSettingsProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  state.familyId = 'cindy';
  state.setFamily.mockReset();
  state.themes = [];
  state.nextThemes = null;
  state.listeners.clear();
  state.remove.mockReset();
  state.refresh.mockReset();
  state.toastSuccess.mockReset();
  state.toastError.mockReset();
  vi.stubGlobal('electronAPI', {
    appearanceSettings: {
      getSync: () => ({}),
      onChanged: () => () => {},
      setPatch: vi.fn(),
    },
    localThemes: { remove: state.remove },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AppearanceSection local theme removal', () => {
  const text = zhCN.settings.appearance.localThemes;
  const removeLabel = (name: string, type: 'light' | 'dark') =>
    text.remove.replace('{{name}}', name).replace('{{type}}', zhCN.settings.appearance.theme[type]);

  it('lists imported local themes and only removes after explicit confirmation', async () => {
    state.themes = [
      packagedTheme({ id: 'mist-light-local', type: 'light' }),
      packagedTheme({ id: 'mist-dark-local', type: 'dark' }),
    ];
    state.remove.mockImplementation(async (id: string) => {
      state.nextThemes = state.themes.filter((theme) => theme.id !== id);
      return { success: true, id, packageRemoved: false };
    });
    renderSettings();

    const removeLight = await screen.findByRole('button', { name: removeLabel('Mist', 'light') });
    const removeDark = screen.getByRole('button', { name: removeLabel('Mist', 'dark') });
    expect(screen.getByText(text.installed)).toBeTruthy();

    fireEvent.click(removeLight);
    expect(state.remove).not.toHaveBeenCalled();
    expect(await screen.findByText(text.removeConfirm.replace('{{name}}', 'Mist').replace('{{type}}', zhCN.settings.appearance.theme.light))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: text.removeConfirmAction }));

    await waitFor(() => expect(state.remove).toHaveBeenCalledExactlyOnceWith('mist-light-local'));
    await waitFor(() => expect(state.refresh).toHaveBeenCalled());
    expect(state.toastSuccess).toHaveBeenCalledWith(
      text.removeSuccess.replace('{{name}}', 'Mist').replace('{{type}}', zhCN.settings.appearance.theme.light),
    );
    expect(screen.queryByRole('button', { name: removeLabel('Mist', 'light') })).toBeNull();
    expect(screen.getByRole('button', { name: removeLabel('Mist', 'dark') })).toBeTruthy();

    fireEvent.click(removeDark);
    fireEvent.click(await screen.findByRole('button', { name: zhCN.commonUi.confirmDialog.cancel }));
    expect(state.remove).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('falls back to the default theme when removing the last theme of the selected family', async () => {
    state.familyId = 'mist-local';
    state.themes = [packagedTheme({ id: 'mist-light-local', type: 'light' })];
    state.remove.mockImplementation(async (id: string) => {
      state.nextThemes = state.themes.filter((theme) => theme.id !== id);
      return { success: true, id, packageRemoved: true };
    });
    renderSettings();

    fireEvent.click(await screen.findByRole('button', { name: removeLabel('Mist', 'light') }));
    fireEvent.click(await screen.findByRole('button', { name: text.removeConfirmAction }));

    await waitFor(() => expect(state.setFamily).toHaveBeenCalledWith('cindy'));
    await waitFor(() => expect(screen.queryByText(text.installed)).toBeNull());
  }, 60_000);

  it('keeps the selected family when another theme of that family remains and reports missing themes', async () => {
    state.familyId = 'mist-local';
    state.themes = [
      packagedTheme({ id: 'mist-light-local', type: 'light' }),
      packagedTheme({ id: 'mist-dark-local', type: 'dark' }),
    ];
    state.remove.mockImplementationOnce(async (id: string) => {
      state.nextThemes = state.themes.filter((theme) => theme.id !== id);
      return { success: true, id, packageRemoved: false };
    });
    renderSettings();

    fireEvent.click(await screen.findByRole('button', { name: removeLabel('Mist', 'light') }));
    fireEvent.click(await screen.findByRole('button', { name: text.removeConfirmAction }));
    await waitFor(() => expect(state.remove).toHaveBeenCalledTimes(1));
    expect(state.setFamily).not.toHaveBeenCalled();

    state.remove.mockResolvedValueOnce({ success: false, code: 'THEME_REMOVE_NOT_FOUND' });
    fireEvent.click(screen.getByRole('button', { name: removeLabel('Mist', 'dark') }));
    fireEvent.click(await screen.findByRole('button', { name: text.removeConfirmAction }));
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith(
      text.removeNotFound.replace('{{name}}', 'Mist').replace('{{type}}', zhCN.settings.appearance.theme.dark),
    ));
  }, 60_000);
});
