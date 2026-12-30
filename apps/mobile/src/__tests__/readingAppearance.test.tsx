// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeOverrideProvider, ThemeProvider, useTheme, useThemedStyles } from '@/theme/ThemeProvider';
import { WorkerReportsSetting } from '@/settings/ReadingAppearanceSettings';
import { useReadingScale } from '@/theme/ReadingScaleContext';
import { createReadingStyles } from '@/theme/useReadingStyles';
import { saveColorBlindFriendly, saveReadingScale } from '@/theme/readingAppearanceStore';
import { resolveThemeColors, textStyles, type ThemeColors } from '@/theme/tokens';

const disk = vi.hoisted(() => ({
  values: new Map<string, string>(),
  barrier: null as Promise<void> | null,
}));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => {
    const saved = disk.values.get(key) ?? null;
    await disk.barrier;
    return saved;
  },
  setItem: async (key: string, value: string) => { disk.values.set(key, value); },
  removeItem: async (key: string) => { disk.values.delete(key); },
} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({ Text: 'span' }));
vi.mock('@/components/MobilePrimitives', () => ({ StatusDot: () => null }));
vi.mock('@/session/SettingsGroupRows', () => ({ useSettingsRowStyles: () => ({}) }));
vi.mock('react-native', () => ({
  View: ({ children, accessibilityRole, accessibilityLabel }: {
    children: ReactNode; accessibilityRole?: string; accessibilityLabel?: string;
  }) => <div role={accessibilityRole} aria-label={accessibilityLabel}>{children}</div>,
  Pressable: ({ children, onPress, accessibilityState }: {
    children: ReactNode; onPress: () => void; accessibilityState: { checked: boolean };
  }) => <button role="radio" aria-checked={accessibilityState.checked} onClick={onPress}>{children}</button>,
  Appearance: { setColorScheme: vi.fn() },
  useColorScheme: () => 'light',
  Platform: { select: () => 'monospace' },
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const make = (colors: ThemeColors) => ({
  body: textStyles.bodyLarge,
  code: textStyles.bodySmall,
  action: textStyles.footnote,
  dot: { backgroundColor: colors.statusReady },
});
const useReadingSheet = createReadingStyles(make, ['body', 'code']);
function Consumer() {
  const theme = useTheme();
  const scale = useReadingScale();
  const reading = useReadingSheet();
  const chrome = useThemedStyles(make);
  return <>
    <output>{JSON.stringify({ ready: theme.preferenceReady, oneLine: theme.oneLineWorkerReports, scale, body: reading.body, code: reading.code,
      action: reading.action, sharedChrome: reading.action === chrome.action, dot: chrome.dot.backgroundColor })}</output>
    <button onClick={() => void theme.setReadingScale('xs')}>Size</button>
    <button onClick={() => void theme.setColorBlindFriendly(!theme.colorBlindFriendly)}>Colors</button>
    <WorkerReportsSetting />
  </>;
}

describe('reading appearance at launch and while reading', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    disk.values.clear(); disk.barrier = null;
    container = document.createElement('div'); root = createRoot(container);
  });
  afterEach(() => act(() => root.unmount()));
  function draw() {
    act(() => root.render(<ThemeProvider><Consumer />
      <ThemeOverrideProvider mode="dark"><Consumer /></ThemeOverrideProvider></ThemeProvider>));
  }
  function value(index = 0) { return JSON.parse(container.querySelectorAll('output')[index].textContent!); }
  async function click(index: number) {
    await act(async () => container.querySelectorAll('button')[index].click());
  }

  it('defaults to previews and remembers the Worker report choice across launches', async () => {
    await act(async () => draw());
    expect(value().oneLine).toBe(false);
    const options = () => container.querySelectorAll<HTMLButtonElement>(
      '[role="radiogroup"][aria-label="settings.appearance.workerReports.title"] [role="radio"]',
    );
    expect(options()[0].textContent).toBe('settings.appearance.workerReports.preview');
    expect(options()[0].getAttribute('aria-checked')).toBe('true');
    expect(options()[1].textContent).toBe('settings.appearance.workerReports.oneLine');
    await act(async () => options()[1].click());
    expect(value(1).oneLine).toBe(true);
    act(() => root.render(null));
    await act(async () => draw());
    expect(value().oneLine).toBe(true);
    expect(options()[1].getAttribute('aria-checked')).toBe('true');
    await act(async () => options()[0].click());
    act(() => root.render(null));
    await act(async () => draw());
    expect(value().oneLine).toBe(false);
  });

  it('waits for saved settings, then refreshes both overridden and main cached palettes on each switch', async () => {
    await saveReadingScale('xl');
    await saveColorBlindFriendly(true);
    let release!: () => void;
    disk.barrier = new Promise<void>(resolve => { release = resolve; });
    draw();
    expect(value().ready).toBe(false);
    await act(async () => release());
    expect(value()).toMatchObject({ ready: true, scale: 'xl', body: { fontSize: 21.25, lineHeight: 32.5 },
      code: { fontSize: 18.75, lineHeight: 25 }, action: textStyles.footnote, sharedChrome: true });
    for (const friendly of [true, false, true]) {
      if (value().dot !== resolveThemeColors('light', friendly).statusReady) await click(1);
      expect(value().dot).toBe(resolveThemeColors('light', friendly).statusReady);
      expect(value(1).dot).toBe(resolveThemeColors('dark', friendly).statusReady);
    }
  });

  it('keeps a newer size choice made before the independent status preference finishes loading', async () => {
    await saveReadingScale('xl');
    await saveColorBlindFriendly(true);
    let release!: () => void;
    disk.barrier = new Promise<void>(resolve => { release = resolve; });
    draw();
    await click(0);
    await act(async () => release());
    expect(value()).toMatchObject({ ready: true, scale: 'xs', body: { fontSize: 17 * 0.88, lineHeight: 26 * 0.88 },
      dot: resolveThemeColors('light', true).statusReady, sharedChrome: true });
  });
});
