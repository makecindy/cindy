// @vitest-environment jsdom
import { act, createContext, useContext } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSendOriginalImagesPreference,
  loadSendOriginalImagesPreference,
  resetSendOriginalImagesPreferenceForTests,
  saveSendOriginalImagesPreference,
} from '@/session/originalImagePreference';
import { OriginalImageToggleRow } from '@/session/OriginalImageToggleRow';
import { ContextSheetToggleRow as NativeContextSheetToggleRow } from '@/session/ContextSheet.ios';
import { palettes, type ThemeMode } from '@/theme/tokens';

const storage = vi.hoisted(() => ({
  map: new Map<string, string>(),
  getItem: vi.fn(async (key: string) => storage.map.get(key) ?? null),
  setItem: vi.fn(async (key: string, value: string) => { storage.map.set(key, value); }),
}));

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: storage.getItem,
    setItem: storage.setItem,
  },
}));

const themeCtx = createContext<ThemeMode>('light');

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  const useColors = () => tokens.palettes[useContext(themeCtx)];
  return {
    ...tokens,
    useTheme: () => ({ mode: useContext(themeCtx), colors: useColors() }),
    useThemedStyles: (makeStyles: (colors: (typeof tokens.palettes)['light']) => unknown) => makeStyles(useColors()),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('lucide-react-native', () => ({
  ChevronDown: () => null,
  ChevronRight: () => null,
  Folder: () => null,
  Maximize2: ({ color }: { color?: string }) => <span data-icon="maximize2" data-color={color} />,
  Plus: () => null,
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: () => null,
}));

vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: () => null }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: () => null }));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({ AnchoredPullDownMenu: () => null }));
vi.mock('@/platform/chrome/nativeGlassButtonStyle.ios', () => ({ useNativeGlassButtonStyle: () => [] }));
vi.mock('@/components/NativeErrorNotice.ios', () => ({ NativeErrorNotice: () => null }));
vi.mock('@/session/ComposerNativeSection', () => ({ ComposerNativeSection: () => null }));
vi.mock('@/session/ComposerSheet', () => ({ ComposerSheet: () => null }));
vi.mock('@/session/nativeTextDraft', () => ({ useNativeTextDraft: () => ({}) }));

vi.mock('react-native', () => ({
  ActivityIndicator: () => null,
  Platform: { OS: 'android' },
  Pressable: ({ children, onPress, disabled, accessibilityRole, accessibilityState, testID }: any) => (
    <button
      aria-checked={accessibilityState?.checked}
      data-testid={testID}
      disabled={disabled}
      onClick={onPress}
      role={accessibilityRole}
      type="button"
    >
      {typeof children === 'function' ? children({ pressed: false }) : children}
    </button>
  ),
  StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
  Switch: ({ value, trackColor, thumbColor, onValueChange, disabled }: any) => (
    <input
      checked={value}
      data-thumb-color={thumbColor}
      data-track-false={trackColor?.false}
      data-track-true={trackColor?.true}
      disabled={disabled}
      onChange={() => onValueChange(!value)}
      type="checkbox"
    />
  ),
  View: ({ children }: any) => <div>{children}</div>,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));

vi.mock('@expo/ui/swift-ui', () => ({
  Button: () => null,
  HStack: ({ children }: any) => <div>{children}</div>,
  Image: () => null,
  Menu: () => null,
  Picker: () => null,
  ProgressView: () => null,
  RNHostView: ({ children }: any) => <div>{children}</div>,
  ScrollView: () => null,
  Spacer: () => null,
  Text: ({ children }: any) => <span>{children}</span>,
  TextField: () => null,
  Toggle: ({ isOn, onIsOnChange, testID, children, modifiers }: any) => (
    <button
      aria-checked={isOn}
      data-modifiers={JSON.stringify(modifiers)}
      data-testid={testID}
      onClick={() => onIsOnChange(!isOn)}
      role="switch"
      type="button"
    >
      {children}
    </button>
  ),
  VStack: () => null,
}));

vi.mock('@expo/ui/swift-ui/modifiers', () => {
  const tag = (name: string) => (...args: unknown[]) => ({ name, args });
  return {
    accessibilityAddTraits: tag('accessibilityAddTraits'),
    accessibilityHidden: tag('accessibilityHidden'),
    accessibilityHint: tag('accessibilityHint'),
    accessibilityLabel: tag('accessibilityLabel'),
    background: tag('background'),
    buttonStyle: tag('buttonStyle'),
    contentShape: tag('contentShape'),
    disabled: tag('disabled'),
    font: tag('font'),
    frame: tag('frame'),
    foregroundStyle: tag('foregroundStyle'),
    layoutPriority: tag('layoutPriority'),
    lineLimit: tag('lineLimit'),
    listRowInsets: tag('listRowInsets'),
    listRowSeparator: tag('listRowSeparator'),
    menuIndicator: tag('menuIndicator'),
    onLongPressGesture: tag('onLongPressGesture'),
    onTapGesture: tag('onTapGesture'),
    padding: tag('padding'),
    pickerStyle: tag('pickerStyle'),
    shapes: { rectangle: () => 'rect', capsule: () => 'capsule' },
    tag: tag('tag'),
    tint: tag('tint'),
    truncationMode: tag('truncationMode'),
  };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const cleanups: (() => void)[] = [];

beforeEach(() => {
  storage.map.clear();
  storage.getItem.mockClear();
  storage.setItem.mockClear();
  resetSendOriginalImagesPreferenceForTests();
});

afterEach(() => {
  cleanups.splice(0).forEach((fn) => fn());
});

describe('originalImagePreference store', () => {
  it('defaults to false, persists updates to AsyncStorage, and restores on load', async () => {
    expect(getSendOriginalImagesPreference()).toBe(false);
    await expect(loadSendOriginalImagesPreference()).resolves.toBe(false);

    await saveSendOriginalImagesPreference(true);
    expect(getSendOriginalImagesPreference()).toBe(true);
    expect(storage.map.get('cindy.mobile.send-original-images.v1')).toBe('1');

    resetSendOriginalImagesPreferenceForTests();
    await expect(loadSendOriginalImagesPreference()).resolves.toBe(true);
    expect(getSendOriginalImagesPreference()).toBe(true);
  });

  it('prevents an older pending load from overwriting a newer save', async () => {
    let resolveRead!: (value: string | null) => void;
    storage.getItem.mockReturnValueOnce(new Promise((resolve) => { resolveRead = resolve; }));

    const pendingLoad = loadSendOriginalImagesPreference();
    await saveSendOriginalImagesPreference(true);
    resolveRead('0');
    await pendingLoad;

    expect(getSendOriginalImagesPreference()).toBe(true);
  });

  it('reverts to last persisted value on failed write without reverting a newer write', async () => {
    await saveSendOriginalImagesPreference(true);
    expect(getSendOriginalImagesPreference()).toBe(true);

    storage.setItem.mockRejectedValueOnce(new Error('disk full'));
    await expect(saveSendOriginalImagesPreference(false)).rejects.toThrow('disk full');
    expect(getSendOriginalImagesPreference()).toBe(true);
    await expect(loadSendOriginalImagesPreference()).resolves.toBe(true);

    let rejectFirst!: (err: Error) => void;
    storage.setItem.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectFirst = reject; }));
    const first = saveSendOriginalImagesPreference(false);
    const second = saveSendOriginalImagesPreference(false);
    rejectFirst(new Error('transient io error'));
    await expect(first).rejects.toThrow('transient io error');
    await expect(second).resolves.toBeUndefined();
    expect(getSendOriginalImagesPreference()).toBe(false);
    expect(storage.map.get('cindy.mobile.send-original-images.v1')).toBe('0');
  });

  it('waits for pending initial load before rolling back a failed cold-start write and preserves newer saves', async () => {
    let resolveRead!: (value: string | null) => void;
    storage.getItem.mockReturnValueOnce(new Promise((resolve) => { resolveRead = resolve; }));
    storage.setItem.mockRejectedValueOnce(new Error('cold-start write failed'));

    const initialLoad = loadSendOriginalImagesPreference();
    const failedWrite = saveSendOriginalImagesPreference(true);
    let settled = false;
    const observedFailure = failedWrite.catch((err) => {
      settled = true;
      return err;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    resolveRead('1');
    const err = await observedFailure;
    expect((err as Error).message).toBe('cold-start write failed');
    await expect(initialLoad).resolves.toBe(true);
    expect(getSendOriginalImagesPreference()).toBe(true);
    await expect(loadSendOriginalImagesPreference()).resolves.toBe(true);

    resetSendOriginalImagesPreferenceForTests();
    let resolveSecondRead!: (value: string | null) => void;
    storage.getItem.mockReturnValueOnce(new Promise((resolve) => { resolveSecondRead = resolve; }));
    storage.setItem.mockRejectedValueOnce(new Error('first write failed'));

    const secondLoad = loadSendOriginalImagesPreference();
    const firstColdWrite = saveSendOriginalImagesPreference(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const newerWrite = saveSendOriginalImagesPreference(false);
    resolveSecondRead('1');

    await expect(firstColdWrite).rejects.toThrow('first write failed');
    await expect(newerWrite).resolves.toBeUndefined();
    await secondLoad;
    expect(getSendOriginalImagesPreference()).toBe(false);
    expect(storage.map.get('cindy.mobile.send-original-images.v1')).toBe('0');
  });

  it('logs one throttled controlled diagnostic on storage read failure without leaking raw messages', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const readError = Object.assign(new Error('sensitive /private/var/db/secret detail'), { code: 'SQLITE_IOERR' });
      storage.getItem.mockRejectedValueOnce(readError);
      storage.getItem.mockRejectedValueOnce(new Error('second failure should be throttled'));

      await expect(loadSendOriginalImagesPreference()).resolves.toBe(false);
      await expect(loadSendOriginalImagesPreference()).resolves.toBe(false);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('[original-image-preference]', {
        operation: 'originalImagePreference',
        phase: 'read',
        code: 'SQLITE_IOERR',
      });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('sensitive');

      storage.getItem.mockResolvedValueOnce('1');
      await expect(loadSendOriginalImagesPreference()).resolves.toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('OriginalImageToggleRow & ContextSheetToggleRow (Light & Dark)', () => {
  it.each(['light', 'dark'] as const)('renders themed switch tokens and toggles persisted preference in %s mode', async (mode) => {
    const host = document.createElement('div');
    const root = createRoot(host);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        <themeCtx.Provider value={mode}>
          <OriginalImageToggleRow testID="sheet.originalImage" />
        </themeCtx.Provider>,
      );
    });

    const row = host.querySelector('[data-testid="sheet.originalImage"]') as HTMLButtonElement;
    const toggle = host.querySelector('input[type="checkbox"]') as HTMLInputElement;
    const icon = host.querySelector('[data-icon="maximize2"]') as HTMLSpanElement;

    expect(row.getAttribute('role')).toBe('switch');
    expect(row.getAttribute('aria-checked')).toBe('false');
    expect(icon.dataset.color).toBe(palettes[mode].textPrimary);
    expect(toggle.dataset.trackFalse).toBe(palettes[mode].surfaceChip);
    expect(toggle.dataset.trackTrue).toBe(palettes[mode].cta);
    expect(toggle.dataset.thumbColor).toBe(palettes[mode].textSecondary);

    await act(async () => {
      row.click();
    });
    expect(getSendOriginalImagesPreference()).toBe(true);
    expect(row.getAttribute('aria-checked')).toBe('true');
    expect(toggle.dataset.thumbColor).toBe(palettes[mode].ctaText);
  });

  it.each(['light', 'dark'] as const)('renders iOS native ContextSheetToggleRow with 44pt minHeight and theme tint in %s mode', async (mode) => {
    const onChange = vi.fn();
    const host = document.createElement('div');
    const root = createRoot(host);
    cleanups.push(() => act(() => root.unmount()));

    await act(async () => {
      root.render(
        <themeCtx.Provider value={mode}>
          <NativeContextSheetToggleRow
            label="Original image"
            onValueChange={onChange}
            testID="ios.originalImage"
            value={false}
          />
        </themeCtx.Provider>,
      );
    });

    const btn = host.querySelector('[data-testid="ios.originalImage"]') as HTMLButtonElement;
    const modifiers = JSON.parse(btn.dataset.modifiers ?? '[]') as Array<{ name: string; args: unknown[] }>;
    expect(modifiers).toContainEqual({ name: 'frame', args: [{ minHeight: 44 }] });
    expect(modifiers).toContainEqual({ name: 'tint', args: [palettes[mode].inputCaret] });

    await act(async () => {
      btn.click();
    });
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('handles rejected AsyncStorage writes from toggle UI without unhandledRejection and reverts switch state', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.on('unhandledRejection', onUnhandled);
    try {
      const host = document.createElement('div');
      const root = createRoot(host);
      cleanups.push(() => act(() => root.unmount()));

      await act(async () => {
        root.render(
          <themeCtx.Provider value="light">
            <OriginalImageToggleRow testID="sheet.originalImage" />
          </themeCtx.Provider>,
        );
      });

      const row = host.querySelector('[data-testid="sheet.originalImage"]') as HTMLButtonElement;
      expect(row.getAttribute('aria-checked')).toBe('false');

      storage.setItem.mockRejectedValueOnce(Object.assign(new Error('storage full /private/path'), { code: 'ENOSPC' }));
      await act(async () => {
        row.click();
        await Promise.resolve();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(unhandled).toEqual([]);
      expect(getSendOriginalImagesPreference()).toBe(false);
      expect(row.getAttribute('aria-checked')).toBe('false');
      expect(warnSpy).toHaveBeenCalledWith('[original-image-preference]', {
        operation: 'originalImagePreference',
        phase: 'write',
        code: 'ENOSPC',
      });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('storage full');
    } finally {
      warnSpy.mockRestore();
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
