// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';

import '../../themes/colors';
import { bootstrapLocalThemesSync, getLocalThemes } from '../../themes/local-themes';
import { themeService } from '../../themes/theme-service';
import { tryGetFamily } from '../../themes/families';
import { DEFAULT_APPEARANCE_SETTINGS } from '../../../shared/appearanceSettings';
import type { LocalThemesResult } from '../../../shared/local-themes';
import {
  __resetLoginFirstLaunchLightGateForTest,
  endLoginFirstLaunchLightGate,
  followLocalThemeChanges,
  followSystemThemeChanges,
  getInitialThemeVariant,
  needsSavedLocalThemes,
  ThemeProvider,
  useTheme,
} from '../useTheme';

const applyVibrancyMock = vi.fn();
vi.mock('../../lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../../i18n', () => ({ default: { t: (key: string) => key } }));
let systemPrefersDark = false;

vi.stubGlobal('matchMedia', (q: string) => ({
  matches: systemPrefersDark,
  media: q,
  addEventListener: () => {},
  removeEventListener: () => {},
}));

function wrapper({ children }: { children: ReactNode }) {
  return createElement(ThemeProvider, null, children);
}

function utilityWindowWrapper({ children }: { children: ReactNode }) {
  return createElement(ThemeProvider, { children, syncWindowVibrancy: false });
}

function dispatchStorage(key: string, newValue: string | null) {
  const event = new Event('storage');
  Object.defineProperty(event, 'key', { value: key });
  Object.defineProperty(event, 'newValue', { value: newValue });
  window.dispatchEvent(event);
}

describe('useTheme 跨窗口主题同步(D2-3)', () => {
  beforeEach(() => {
    __resetLoginFirstLaunchLightGateForTest();
    systemPrefersDark = false;
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.wallpaperActive;
    document.documentElement.classList.remove('dark');
    vi.spyOn(themeService, 'applyTheme').mockImplementation(() => {});
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      theme: { applyVibrancy: applyVibrancyMock },
    };
    applyVibrancyMock.mockClear();
  });

  describe('standalone sidebar system theme', () => {
    let media: MediaQueryList;
    let dispose: (() => void) | undefined;

    beforeEach(() => {
      vi.mocked(themeService.applyTheme).mockClear();
      media = Object.assign(new EventTarget(), {
        matches: false,
        media: '(prefers-color-scheme: dark)',
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }) as MediaQueryList;
      vi.spyOn(window, 'matchMedia').mockReturnValue(media);
      dispose = undefined;
    });

    afterEach(() => {
      dispose?.();
      vi.mocked(window.matchMedia).mockRestore();
    });

    function changeSystemTheme(dark: boolean) {
      Object.defineProperty(media, 'matches', { value: dark, configurable: true });
      media.dispatchEvent(new Event('change'));
    }

    it.each([true, false])('applies the system appearance when darkness becomes %s', (dark) => {
      localStorage.setItem('theme', 'system');
      document.documentElement.classList.toggle('dark', !dark);
      dispose = followSystemThemeChanges();

      changeSystemTheme(dark);

      expect(themeService.applyTheme).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ type: dark ? 'dark' : 'light' }),
      );
    });

    it.each(['light', 'dark'])('ignores the system when the stored preference is fixed to %s', (preference) => {
      localStorage.setItem('theme', preference);
      dispose = followSystemThemeChanges();

      changeSystemTheme(preference === 'light');

      expect(themeService.applyTheme).not.toHaveBeenCalled();
    });

    it('reads the latest preference when a fixed window switches back to following system', () => {
      localStorage.setItem('theme', 'light');
      dispose = followSystemThemeChanges();
      changeSystemTheme(true);
      expect(themeService.applyTheme).not.toHaveBeenCalled();

      localStorage.setItem('theme', 'system');
      changeSystemTheme(false);
      changeSystemTheme(true);

      expect(themeService.applyTheme).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'dark' }));
    });

    it('keeps the first-login light gate and resumes after it ends', () => {
      expect(getInitialThemeVariant().theme.type).toBe('light');
      dispose = followSystemThemeChanges();
      changeSystemTheme(true);
      expect(themeService.applyTheme).not.toHaveBeenCalled();

      endLoginFirstLaunchLightGate();

      expect(themeService.applyTheme).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'dark' }));
    });

    it('stops applying system appearance after its listener is disposed', () => {
      localStorage.setItem('theme', 'system');
      dispose = followSystemThemeChanges();
      changeSystemTheme(true);
      expect(themeService.applyTheme).toHaveBeenCalledOnce();

      dispose();
      dispose = undefined;
      changeSystemTheme(false);

      expect(themeService.applyTheme).toHaveBeenCalledOnce();
    });
  });

  it('retains an explicit local family while the catalogue is loading and restores it when available', () => {
    localStorage.setItem('theme', 'dark');
    localStorage.setItem('theme.familyId', 'pending-local');
    localStorage.setItem('theme.darkId', 'github-dark');
    let push: (payload: LocalThemesResult) => void = () => {};
    Object.assign(window.electronAPI, { localThemes: {
      listSync: () => ({ success: true, themes: [], diagnostics: [] }),
      onChanged: (callback: typeof push) => { push = callback; return () => {}; },
    } });
    bootstrapLocalThemesSync();
    expect(needsSavedLocalThemes()).toBe(true);
    expect(getInitialThemeVariant().theme.id).toBe('github-dark');
    const { result } = renderHook(() => useTheme(), { wrapper: utilityWindowWrapper });
    expect(localStorage.getItem('theme.familyId')).toBe('pending-local');

    act(() => push({
      success: true,
      themes: [{ id: 'pending-local', type: 'dark', name: 'Pending', colors: {} }],
      diagnostics: [],
    }));
    expect(result.current.familyId).toBe('pending-local');
    expect(getInitialThemeVariant().theme.id).toBe('pending-local');
    expect(localStorage.getItem('theme.familyId')).toBe('pending-local');
    localStorage.setItem('theme.familyId', 'cindy');
    expect(needsSavedLocalThemes()).toBe(false);
  });

  it('starts and switches builtin themes from legacy storage even when Host settings are unreadable', () => {
    const unavailable = vi.fn(() => { throw new Error('Appearance file unreadable'); });
    Object.assign(window.electronAPI, { appearanceSettings: {
      getSync: unavailable, selectTheme: unavailable, migrateTheme: unavailable,
      onChanged: unavailable,
    } });
    localStorage.setItem('theme', 'dark');
    localStorage.setItem('theme.familyId', 'default');
    expect(getInitialThemeVariant().theme.type).toBe('dark');
    const { result } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.familyId).toBe('default');
    expect(localStorage.getItem('theme')).toBe('dark');
    for (const mode of ['system', 'light', 'dark'] as const) {
      act(() => result.current.setTheme(mode));
      expect(result.current.theme).toBe(mode);
      expect(localStorage.getItem('theme')).toBe(mode);
    }
    act(() => result.current.setFamily('cindy'));
    expect(result.current.familyId).toBe('cindy');
    expect(localStorage.getItem('theme.familyId')).toBe('cindy');
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('prepares an explicit package before saving its selection and clears defaults only when leaving a package', async () => {
    vi.mocked(themeService.applyTheme).mockRestore();
    localStorage.setItem('theme', 'light');
    localStorage.setItem('theme.familyId', 'default');
    const builtin = structuredClone(tryGetFamily('cindy'));
    const loose = { id: 'loose-local', name: 'Loose', type: 'light' as const, colors: {} };
    const install = (themes: LocalThemesResult['themes']) => {
      Object.assign(window.electronAPI, { localThemes: {
        listSync: () => ({ success: true, themes, diagnostics: [] }), onChanged: () => () => {},
      } });
      bootstrapLocalThemesSync();
    };
    install([loose]);
    const originalLoose = getLocalThemes()[0];
    install([{ ...loose, appearance: { density: 0.9 } }, {
      id: 'paper-light-local', family: 'paper', name: 'Paper', type: 'light', colors: {},
      packageSha256: 'a'.repeat(64), appearance: { uiFont: { family: 'Theme Font' }, motion: 0 },
    }]);
    expect(getLocalThemes()[0]).toEqual(originalLoose);
    expect(tryGetFamily('cindy')).toEqual(builtin);
    let complete!: (value: typeof DEFAULT_APPEARANCE_SETTINGS) => void;
    const selectTheme = vi.fn(() => new Promise<typeof DEFAULT_APPEARANCE_SETTINGS>(resolve => { complete = resolve; }));
    Object.assign(window.electronAPI, { appearanceSettings: {
      getSync: () => DEFAULT_APPEARANCE_SETTINGS, onChanged: () => () => {}, selectTheme,
    } });
    const { result, unmount } = renderHook(() => useTheme(), { wrapper });
    expect(selectTheme).not.toHaveBeenCalled();
    const previousTheme = document.documentElement.dataset.theme;
    act(() => { result.current.setFamily('paper-local'); });
    expect(document.documentElement.dataset.theme).toBe(previousTheme);
    expect(result.current.familyId).toBe('default');
    expect(localStorage.getItem('theme.familyId')).toBe('default');
    expect(selectTheme).toHaveBeenCalledExactlyOnceWith({ mode: 'light', familyId: 'paper-local' });
    await act(async () => { complete(DEFAULT_APPEARANCE_SETTINGS); });
    expect(document.documentElement.dataset.theme).toBe('paper-light-local');
    expect(result.current.familyId).toBe('paper-local');
    expect(localStorage.getItem('theme.familyId')).toBe('paper-local');
    selectTheme.mockResolvedValue(DEFAULT_APPEARANCE_SETTINGS);
    await act(async () => { result.current.setFamily('default'); });
    expect(selectTheme).toHaveBeenLastCalledWith(null);
    expect(selectTheme).toHaveBeenCalledTimes(2);
    await act(async () => { result.current.setFamily('loose-local'); result.current.setTheme('dark'); });
    expect(selectTheme).toHaveBeenCalledTimes(2);
    expect(localStorage.getItem('theme.familyId')).toBe('loose-local');
    unmount();
  });

  it.each(['builtin', 'absent', 'package', 'mode', 'accepted'])(
    'keeps the original selection and palette throughout package rejection (%s)', async scenario => {
      vi.mocked(themeService.applyTheme).mockRestore();
      const packaged = (family: string, type: 'light' | 'dark') => ({
        id: `${family}-${type}-local`, family, name: family, type, colors: { surface: '#fafafa' },
        packageSha256: 'a'.repeat(64), appearance: { density: 0.9 },
      });
      let previousFamily = scenario === 'builtin' ? 'default' : scenario === 'absent' ? 'cindy' : 'kept-local';
      if (scenario !== 'absent') {
        localStorage.setItem('theme', 'system');
        localStorage.setItem('theme.familyId', previousFamily);
      }
      let stored = [localStorage.getItem('theme'), localStorage.getItem('theme.familyId')];
      const selectTheme = vi.fn().mockResolvedValue(DEFAULT_APPEARANCE_SETTINGS);
      Object.assign(window.electronAPI, { localThemes: {
        listSync: () => ({ success: true, themes: ['kept', 'broken', 'newer'].flatMap(family =>
          [packaged(family, 'light'), packaged(family, 'dark')]), diagnostics: [] }),
        onChanged: () => () => {},
      }, appearanceSettings: { getSync: () => DEFAULT_APPEARANCE_SETTINGS,
        onChanged: () => () => {}, selectTheme } });
      bootstrapLocalThemesSync();
      const { result, unmount } = renderHook(() => useTheme(), { wrapper });
      await act(async () => {});
      if (scenario === 'accepted') {
        await act(async () => { result.current.setFamily('newer-local'); });
        previousFamily = 'newer-local';
        stored = [localStorage.getItem('theme'), localStorage.getItem('theme.familyId')];
      }
      const previousTheme = themeService.getCurrentTheme();
      const acceptedCalls = selectTheme.mock.calls.length;
      const writes = vi.spyOn(Storage.prototype, 'setItem');
      const rejects: Array<(reason: Error) => void> = [];
      selectTheme.mockImplementation((selection: unknown) => selection === null
        ? Promise.resolve(DEFAULT_APPEARANCE_SETTINGS)
        : new Promise((_resolve, reject) => { rejects.push(reject); }));
      act(() => {
        if (scenario === 'mode') result.current.setTheme('dark');
        else result.current.setFamily('broken-local');
      });
      expect(result.current.familyId).toBe(previousFamily);
      expect(result.current.theme).toBe('system');
      expect([localStorage.getItem('theme'), localStorage.getItem('theme.familyId')]).toEqual(stored);
      expect(themeService.getCurrentTheme()).toBe(previousTheme);
      expect(writes).not.toHaveBeenCalled();
      const requests = rejects.length;
      await act(async () => { rejects.at(-1)!(new Error('Invalid resource')); await vi.dynamicImportSettled(); });
      expect(result.current.familyId).toBe(previousFamily);
      expect(result.current.theme).toBe('system');
      expect([localStorage.getItem('theme'), localStorage.getItem('theme.familyId')]).toEqual(stored);
      expect(themeService.getCurrentTheme()).toBe(previousTheme);
      expect(document.documentElement.dataset.theme).toBe(previousTheme!.id);
      expect(selectTheme).toHaveBeenCalledTimes(acceptedCalls + requests);
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
      selectTheme.mockResolvedValue(DEFAULT_APPEARANCE_SETTINGS);
      act(() => result.current.setFamily('default'));
      await act(async () => {});
      unmount();
    },
  );

  it.each(['package', 'builtin', 'loose', 'same-mode', 'storage'] as const)(
    'discards a successful package preparation superseded by %s', async next => {
      vi.mocked(themeService.applyTheme).mockRestore();
      localStorage.setItem('theme', 'light');
      localStorage.setItem('theme.familyId', 'default');
      const complete: Array<(value: typeof DEFAULT_APPEARANCE_SETTINGS) => void> = [];
      const selectTheme = vi.fn((selection: unknown) => selection === null
        ? Promise.resolve(DEFAULT_APPEARANCE_SETTINGS)
        : new Promise<typeof DEFAULT_APPEARANCE_SETTINGS>(resolve => { complete.push(resolve); }));
      Object.assign(window.electronAPI, { localThemes: {
        listSync: () => ({ success: true, diagnostics: [], themes: [
          ...['first', 'last'].map(family => ({ id: `${family}-light-local`, family, name: family,
            type: 'light', colors: {}, packageSha256: 'a'.repeat(64), appearance: { density: 0.9 } })),
          { id: 'loose-local', name: 'Loose', type: 'light', colors: {} },
        ] }), onChanged: () => () => {},
      }, appearanceSettings: { getSync: () => DEFAULT_APPEARANCE_SETTINGS,
        onChanged: () => () => {}, selectTheme } });
      bootstrapLocalThemesSync();
      const { result, unmount } = renderHook(() => useTheme(), { wrapper });
      act(() => { result.current.setFamily('first-local'); });
      act(() => {
        if (next === 'storage') {
          localStorage.setItem('theme.familyId', 'cindy');
          dispatchStorage('theme.familyId', 'cindy');
        } else if (next === 'same-mode') result.current.setTheme('light');
        else result.current.setFamily(next === 'package' ? 'last-local' : next === 'builtin' ? 'cindy' : 'loose-local');
      });
      if (next === 'package') {
        expect(result.current.familyId).toBe('default');
        await act(async () => { complete[1](DEFAULT_APPEARANCE_SETTINGS); });
      }
      const expected = next === 'package' ? 'last-local' : next === 'builtin' || next === 'storage' ? 'cindy' : next === 'loose' ? 'loose-local' : 'default';
      const palette = themeService.getCurrentTheme();
      expect(result.current.familyId).toBe(expected);
      await act(async () => { complete[0](DEFAULT_APPEARANCE_SETTINGS); });
      expect(result.current.familyId).toBe(expected);
      expect(localStorage.getItem('theme.familyId')).toBe(expected);
      expect(themeService.getCurrentTheme()).toBe(palette);
      selectTheme.mockResolvedValue(DEFAULT_APPEARANCE_SETTINGS);
      await act(async () => { result.current.setFamily('default'); });
      unmount();
    },
  );

  it.each(['dark', 'light'] as const)('seeds the attached %s preference before the first paint and backing write', mode => {
    systemPrefersDark = mode === 'light';
    Object.assign(window.electronAPI.theme, { attachedMode: mode });

    expect(getInitialThemeVariant().theme.type).toBe(mode);
    const { result, unmount } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.theme).toBe(mode);
    expect(localStorage.getItem('theme')).toBe(mode);
    expect(applyVibrancyMock).toHaveBeenNthCalledWith(1, 'cindy', mode === 'dark', mode, true, false, null);
    unmount();

    __resetLoginFirstLaunchLightGateForTest();
    delete window.electronAPI.theme.attachedMode;
    expect(getInitialThemeVariant().theme.type).toBe(mode);
    const reopened = renderHook(() => useTheme(), { wrapper });
    expect(reopened.result.current.theme).toBe(mode);
  });

  it.each(['system', 'light', 'dark'] as const)('keeps the local %s choice when an attached window reloads', mode => {
    localStorage.setItem('theme', mode);
    Object.assign(window.electronAPI.theme, { attachedMode: mode === 'dark' ? 'light' : 'dark' });

    getInitialThemeVariant();
    const { result } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.theme).toBe(mode);
    expect(localStorage.getItem('theme')).toBe(mode);
  });

  it('把应用主题模式同步给 main 作为下次 Windows 创建期 backing 镜像', () => {
    localStorage.setItem('theme', 'dark');
    renderHook(() => useTheme(), { wrapper });

    expect(applyVibrancyMock).toHaveBeenCalledWith('cindy', true, 'dark', true, false, null);
  });

  it('utility 窗口复用 ThemeProvider 时不写全局窗口材质快照', () => {
    localStorage.setItem('theme', 'dark');
    renderHook(() => useTheme(), { wrapper: utilityWindowWrapper });

    expect(applyVibrancyMock).not.toHaveBeenCalled();
  });

  it('把单变体家族标记为不随系统模式切换', () => {
    localStorage.setItem('theme.familyId', 'eclipse');
    renderHook(() => useTheme(), { wrapper });

    expect(applyVibrancyMock).toHaveBeenCalledWith('eclipse', true, 'system', false, false, null);
  });

  it('系统深色下真首启按亮色门的实际主题上报 backing，门结束后恢复深色', () => {
    systemPrefersDark = true;
    expect(getInitialThemeVariant().theme.type).toBe('light');

    renderHook(() => useTheme(), { wrapper });
    expect(applyVibrancyMock).toHaveBeenLastCalledWith('cindy', false, 'system', true, false, null);

    act(() => {
      endLoginFirstLaunchLightGate();
    });
    expect(applyVibrancyMock).toHaveBeenLastCalledWith('cindy', true, 'system', true, false, null);
  });

  it('其他窗口切 theme → storage 事件 → 本窗口 theme state 跟随并重应用', () => {
    const { result } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.theme).toBe('system');
    act(() => {
      dispatchStorage('theme', 'dark');
    });
    expect(result.current.theme).toBe('dark');
    expect(themeService.applyTheme).toHaveBeenCalled();
  });

  it('reports actual canvas coverage, deduplicates unchanged coverage and stops observing on unmount', async () => {
    localStorage.setItem('theme', 'dark');
    const { result, unmount } = renderHook(() => useTheme(), { wrapper });
    const root = document.documentElement;
    await act(async () => {
      root.dataset.wallpaperActive = 'true';
    });
    expect(applyVibrancyMock).toHaveBeenLastCalledWith('cindy', true, 'dark', true, true, null);

    const count = applyVibrancyMock.mock.calls.length;
    await act(async () => {
      root.dataset.wallpaperActive = 'true';
    });
    expect(applyVibrancyMock).toHaveBeenCalledTimes(count);

    act(() => {
      result.current.setTheme('light');
    });
    expect(applyVibrancyMock).toHaveBeenLastCalledWith('cindy', false, 'light', true, true, null);
    await act(async () => {
      delete root.dataset.wallpaperActive;
    });
    expect(applyVibrancyMock).toHaveBeenLastCalledWith('cindy', false, 'light', true, false, null);

    unmount();
    applyVibrancyMock.mockClear();
    await act(async () => {
      root.dataset.wallpaperActive = 'true';
    });
    expect(applyVibrancyMock).not.toHaveBeenCalled();
  });

  it('reports a wallpaper canvas already present at ThemeProvider mount', () => {
    localStorage.setItem('theme', 'dark');
    document.documentElement.dataset.wallpaperActive = 'true';
    renderHook(() => useTheme(), { wrapper });
    expect(applyVibrancyMock).toHaveBeenLastCalledWith('cindy', true, 'dark', true, true, null);
  });

  it('无存档时默认 cindy,其他窗口切 familyId=default 后本窗口跟随', () => {
    const { result } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.familyId).toBe('cindy');
    act(() => {
      dispatchStorage('theme.familyId', 'default');
    });
    expect(result.current.familyId).toBe('default');
  });

  it('保留已有用户存储的主题家族选择', () => {
    localStorage.setItem('theme.familyId', 'default');
    const { result } = renderHook(() => useTheme(), { wrapper });
    expect(result.current.familyId).toBe('default');
  });

  it('同一主题家族再次应用时仍通知主题订阅者', () => {
    document.documentElement.dataset.theme = 'cindy-light';
    document.documentElement.classList.remove('dark');
    const { result } = renderHook(() => useTheme(), { wrapper });
    const applySpy = themeService.applyTheme as unknown as ReturnType<typeof vi.fn>;
    applySpy.mockClear();

    act(() => {
      result.current.setFamily('cindy');
    });

    expect(applySpy).toHaveBeenCalledOnce();
  });

  it('非法 theme 值不触发 state 变更', () => {
    const { result } = renderHook(() => useTheme(), { wrapper });
    const before = result.current.theme;
    act(() => {
      dispatchStorage('theme', 'garbage');
    });
    expect(result.current.theme).toBe(before);
  });

  it('非法 familyId(未注册)不触发变更', () => {
    const { result } = renderHook(() => useTheme(), { wrapper });
    const before = result.current.familyId;
    act(() => {
      dispatchStorage('theme.familyId', 'no-such-family');
    });
    expect(result.current.familyId).toBe(before);
  });

  it('无关 key 的 storage 事件不触发主题变更', () => {
    const applySpy = themeService.applyTheme as unknown as ReturnType<typeof vi.fn>;
    applySpy.mockClear();
    const { result } = renderHook(() => useTheme(), { wrapper });
    const beforeTheme = result.current.theme;
    const beforeFamily = result.current.familyId;
    act(() => {
      dispatchStorage('unrelated.key', 'x');
    });
    expect(result.current.theme).toBe(beforeTheme);
    expect(result.current.familyId).toBe(beforeFamily);
  });

it('reports every desktop blur radius and clears the override when returning to artwork', async () => {
  const { unmount } = renderHook(() => useTheme(), { wrapper });
  const root = document.documentElement;
  await act(async () => {
    root.dataset.desktopBackground = 'true';
    root.dataset.desktopBlur = '0';
  });
  expect(applyVibrancyMock.mock.lastCall?.[5]).toBe(0);
  await act(async () => { root.dataset.desktopBlur = '5'; });
  expect(applyVibrancyMock.mock.lastCall?.[5]).toBe(5);
  await act(async () => { root.dataset.desktopBlur = '17'; });
  expect(applyVibrancyMock.mock.lastCall?.[5]).toBe(17);
  await act(async () => { delete root.dataset.desktopBackground; });
  expect(applyVibrancyMock.mock.lastCall?.[5]).toBeNull();
  delete root.dataset.desktopBlur;
  unmount();
});
});

describe('辅助窗口 Omarchy 实时换色', () => {
  it('同 ID 同明暗换色、明暗切换均更新 DOM，停止订阅后不再更新', () => {
    vi.restoreAllMocks();
    __resetLoginFirstLaunchLightGateForTest();
    localStorage.clear();
    localStorage.setItem('theme.familyId', 'omarchy');
    localStorage.setItem('theme', 'light');
    let push: (payload: LocalThemesResult) => void = () => {};
    const payload = (type: 'light' | 'dark', surface: string): LocalThemesResult => ({
      success: true, diagnostics: [], themes: [{ id: 'omarchy', name: 'Omarchy', type, colors: { surface } }],
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      localThemes: {
        listSync: () => payload('light', '#faf4ed'),
        onChanged: (callback: typeof push) => { push = callback; return () => {}; },
      },
      theme: { applyVibrancy: applyVibrancyMock },
    };
    applyVibrancyMock.mockClear();
    bootstrapLocalThemesSync();
    themeService.applyTheme(getInitialThemeVariant().theme);
    const stop = followLocalThemeChanges();
    const root = document.documentElement;
    const surface = () => getComputedStyle(root).getPropertyValue('--surface').trim();
    try {
      expect(surface()).toBe('#faf4ed');
      push(payload('light', '#ffffff'));
      expect(surface()).toBe('#ffffff');
      push(payload('dark', '#142620'));
      expect(surface()).toBe('#142620');
      expect(root.classList.contains('dark')).toBe(true);
      expect(root.style.colorScheme).toBe('dark');
      push(payload('light', '#faf4ed'));
      expect(surface()).toBe('#faf4ed');
      expect(root.classList.contains('dark')).toBe(false);
      expect(root.style.colorScheme).toBe('light');
      expect(applyVibrancyMock).not.toHaveBeenCalled();
      stop();
      push(payload('dark', '#142620'));
      expect(surface()).toBe('#faf4ed');
    } finally {
      stop();
      localStorage.clear();
      document.getElementById('theme-vars')?.remove();
    }
  });
});
