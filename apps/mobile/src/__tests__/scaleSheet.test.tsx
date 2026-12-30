// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider, useTheme, useThemedStyles } from '@/theme/ThemeProvider';
import { MIN_COMPACT_FONT_SIZE, readingLayout, scaleReadableFontSize } from '@/theme/readingLayout';
import { scaleReadingSheetCompact, scaleSheetCompact } from '@/theme/scaleSheet';
import { createReadingStyles } from '@/theme/useReadingStyles';
import { radius, READING_SCALE_VALUES, spacing, textStyles, typeScale, type ThemeColors } from '@/theme/tokens';

vi.mock('@react-native-async-storage/async-storage', () => {
  const values = new Map<string, string>();
  return {
    default: {
      getItem: async (key: string) => values.get(key) ?? null,
      setItem: async (key: string, value: string) => { values.set(key, value); },
      removeItem: async (key: string) => { values.delete(key); },
    },
  };
});
vi.mock('react-native', () => ({
  Appearance: { setColorScheme: vi.fn() },
  useColorScheme: () => 'light',
  Platform: { select: () => 'monospace' },
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('scaleSheetCompact', () => {
  const sheet = {
    body: { ...textStyles.bodyLarge, color: '#0F0F0F' },
    micro: { ...textStyles.micro, color: '#686864' },
    snippet: { fontSize: 4, lineHeight: 6 },
    card: {
      padding: spacing.lg,
      gap: spacing.md,
      borderRadius: radius.container,
      minHeight: 44,
    },
    avatarButton: {
      width: 44,
      height: 44,
      borderRadius: radius.pill,
    },
    drawer: {
      width: 280,
      paddingHorizontal: spacing.lg,
    },
    mediaRow: {
      height: 176,
      marginTop: spacing.sm,
    },
    divider: {
      height: 1,
      marginTop: 2,
    },
  };

  it('returns the exact sheet reference at default and enlarged scales', () => {
    expect(scaleSheetCompact(sheet, 1)).toBe(sheet);
    expect(scaleSheetCompact(sheet, READING_SCALE_VALUES.xl)).toBe(sheet);
  });

  it('scales typography, spacing, radii, and compact controls proportionally at 68% while guarding readability and wide containers', () => {
    const compact = scaleSheetCompact(sheet, READING_SCALE_VALUES.xxxs);
    expect(compact.body).toMatchObject({
      fontSize: scaleReadableFontSize(typeScale.bodyLarge, READING_SCALE_VALUES.xxxs),
      lineHeight: Math.round(textStyles.bodyLarge.lineHeight * READING_SCALE_VALUES.xxxs),
    });
    expect(compact.micro.fontSize).toBe(MIN_COMPACT_FONT_SIZE);
    expect(compact.micro.lineHeight).toBeGreaterThanOrEqual(Math.ceil(MIN_COMPACT_FONT_SIZE * 1.15));
    expect(compact.snippet.fontSize).toBeCloseTo(4 * READING_SCALE_VALUES.xxxs, 5);
    expect(compact.card).toEqual({
      padding: Math.round(spacing.lg * READING_SCALE_VALUES.xxxs),
      gap: Math.round(spacing.md * READING_SCALE_VALUES.xxxs),
      borderRadius: Math.round(radius.container * READING_SCALE_VALUES.xxxs),
      minHeight: 32,
    });
    expect(compact.avatarButton).toEqual({
      width: Math.round(44 * READING_SCALE_VALUES.xxxs),
      height: 32,
      borderRadius: radius.pill,
    });
    expect(compact.drawer).toEqual({
      width: 280,
      paddingHorizontal: Math.round(spacing.lg * READING_SCALE_VALUES.xxxs),
    });
    expect(compact.mediaRow).toEqual({
      height: 176,
      marginTop: Math.round(spacing.sm * READING_SCALE_VALUES.xxxs),
    });
    expect(compact.divider).toBe(sheet.divider);
  });

  it('scales reading sheets safely without disturbing factory-managed row heights or vertical alignment offsets', () => {
    const reading = readingLayout(READING_SCALE_VALUES.xxxs);
    const listSheet = {
      row: { height: 48, paddingTop: 11, paddingHorizontal: spacing.lg, gap: spacing.md, borderRadius: radius.container },
      title: { ...textStyles.subtitle },
    };
    const scaled = scaleReadingSheetCompact(listSheet, reading);
    expect(scaled.row).toEqual({
      height: 48,
      paddingTop: 11,
      paddingHorizontal: Math.round(spacing.lg * READING_SCALE_VALUES.xxxs),
      gap: Math.round(spacing.md * READING_SCALE_VALUES.xxxs),
      borderRadius: Math.round(radius.container * READING_SCALE_VALUES.xxxs),
    });
    expect(scaled.title).toMatchObject({
      fontSize: scaleReadableFontSize(textStyles.subtitle.fontSize, READING_SCALE_VALUES.xxxs),
      lineHeight: reading.scale(textStyles.subtitle.lineHeight),
    });
  });
});

const makeProbe = (colors: ThemeColors) => ({
  body: { ...textStyles.bodyLarge, color: colors.textPrimary },
  action: { ...textStyles.footnote, color: colors.textSecondary },
  card: { padding: spacing.lg, borderRadius: radius.container, backgroundColor: colors.surfaceElevated },
});
const useReadingProbe = createReadingStyles(makeProbe, ['body']);

describe('global compact scaling integration', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(() => act(() => root.unmount()));

  it('compacts useThemedStyles at 68% without double-scaling createReadingStyles text keys', async () => {
    let latest: { themed: ReturnType<typeof makeProbe>; reading: ReturnType<typeof makeProbe> } | null = null;
    function Probe() {
      const theme = useTheme();
      const themed = useThemedStyles(makeProbe);
      const reading = useReadingProbe();
      latest = { themed, reading };
      return (
        <>
          <button onClick={() => void theme.setReadingScale('xxxs')}>68</button>
          <button onClick={() => void theme.setReadingScale('md')}>100</button>
        </>
      );
    }

    await act(async () => root.render(<ThemeProvider><Probe /></ThemeProvider>));
    const defaultThemed = latest!.themed;
    expect(defaultThemed.card.padding).toBe(spacing.lg);

    const buttons = container.querySelectorAll('button');
    await act(async () => buttons[0].click());

    expect(latest!.themed.card.padding).toBe(Math.round(spacing.lg * READING_SCALE_VALUES.xxxs));
    expect(latest!.themed.action.fontSize).toBe(scaleReadableFontSize(textStyles.footnote.fontSize, READING_SCALE_VALUES.xxxs));
    expect(latest!.reading.action).toBe(latest!.themed.action);
    expect(latest!.reading.body.fontSize).toBe(scaleReadableFontSize(textStyles.bodyLarge.fontSize, READING_SCALE_VALUES.xxxs));
    expect(latest!.reading.body.lineHeight).toBeCloseTo(textStyles.bodyLarge.lineHeight * READING_SCALE_VALUES.xxxs, 5);

    await act(async () => buttons[1].click());
    expect(latest!.themed).toBe(defaultThemed);
  });
});
