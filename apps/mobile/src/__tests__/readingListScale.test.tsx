// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homeSessionRowMetrics } from '@/session/homeSessionRowMetrics';
import { TeammateGenerationLabel } from '@/session/TeammateGenerationLabel';
import { ThemeProvider, useTheme } from '@/theme/ThemeProvider';
import { readingLayout } from '@/theme/readingLayout';
import { scaleSheetText, useReadingThemedStyles, type ReadingLayout } from '@/theme/useReadingStyles';
import {
  lineHeight,
  MAX_SYSTEM_FONT_SCALE,
  READING_SCALES,
  READING_SCALE_VALUES,
  textStyles,
  typeScale,
  type ThemeColors,
} from '@/theme/tokens';

vi.mock('@react-native-async-storage/async-storage', () => {
  const values = new Map<string, string>();
  return { default: {
    getItem: async (key: string) => values.get(key) ?? null,
    setItem: async (key: string, value: string) => { values.set(key, value); },
    removeItem: async (key: string) => { values.delete(key); },
  } };
});
vi.mock('react-native', () => ({
  Appearance: { setColorScheme: vi.fn() },
  useColorScheme: () => 'light',
  Platform: { select: () => 'monospace' },
  StyleSheet: { create: <T,>(styles: T) => styles },
}));
const runningPreview = vi.hoisted(() => ({ style: {} as Record<string, unknown> }));
vi.mock('@/session/useCompanionGenerationCopy', () => ({ useCompanionGenerationCopy: () => 'Working' }));
vi.mock('@/session/WorkingStatusText', () => ({
  WorkingStatusText: ({ style }: { style: Record<string, unknown> }) => { runningPreview.style = style; return null; },
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const STATUS_MARK_HALF = 12;

function titleCenter(height: number, reading: ReadingLayout): number {
  const title = reading.scale(lineHeight.listTitle);
  const preview = reading.scale(lineHeight.bodySmall);
  return (height - 12 - title - preview) / 2 + 6 + title / 2;
}

describe('task list rows at every reading size', () => {
  it('keeps the default size at the existing 70 / 52 row heights and icon position', () => {
    expect(homeSessionRowMetrics(readingLayout(READING_SCALE_VALUES.md))).toEqual({
      height: 70, singleLineHeight: 52, verticalPadding: 6, iconTop: 15, iconTopShift: 0,
    });
  });

  it('grows rows with the text, fits the system font cap, and keeps the status icon on the title line', () => {
    const base = readingLayout(1);
    const iconOffset = 15 + STATUS_MARK_HALF - titleCenter(70, base);
    let previous = { height: 0, singleLineHeight: 0 };
    for (const scale of READING_SCALES) {
      const multiplier = READING_SCALE_VALUES[scale];
      const reading = readingLayout(multiplier);
      const row = homeSessionRowMetrics(reading);
      const textHeight = lineHeight.listTitle + lineHeight.bodySmall;
      const chrome = row.verticalPadding * 2;
      expect(row.height, scale).toBeGreaterThanOrEqual(chrome + textHeight * multiplier * MAX_SYSTEM_FONT_SCALE);
      expect(row.singleLineHeight, scale).toBeGreaterThanOrEqual(chrome + lineHeight.listTitle * multiplier * MAX_SYSTEM_FONT_SCALE);
      expect(row.height, scale).toBeGreaterThan(previous.height);
      expect(row.singleLineHeight, scale).toBeGreaterThanOrEqual(previous.singleLineHeight);
      expect(Math.abs(row.iconTop + STATUS_MARK_HALF - titleCenter(row.height, reading) - iconOffset), scale)
        .toBeLessThanOrEqual(0.5);
      previous = row;
    }
    expect(homeSessionRowMetrics(readingLayout(READING_SCALE_VALUES.xl)).height).toBeGreaterThan(70);
    expect(homeSessionRowMetrics(readingLayout(READING_SCALE_VALUES.xs)).height).toBeLessThan(70);
    expect(homeSessionRowMetrics(readingLayout(READING_SCALE_VALUES.xxxs)).height).toBe(48);
  });
});

describe('scaling a whole style sheet', () => {
  const sheet = {
    title: { ...textStyles.subtitle, color: 'black' },
    caption: { fontSize: 12 },
    row: { height: 70, paddingTop: 6 },
  };

  it('returns the same sheet at the default size', () => {
    expect(scaleSheetText(sheet, readingLayout(1))).toBe(sheet);
  });

  it('scales every text style and rounds line heights, leaving layout styles untouched', () => {
    const scaled = scaleSheetText(sheet, readingLayout(READING_SCALE_VALUES.xl));
    expect(scaled.title).toMatchObject({
      color: 'black',
      fontSize: textStyles.subtitle.fontSize * 1.25,
      lineHeight: Math.round(textStyles.subtitle.lineHeight * 1.25),
    });
    expect(scaled.caption).toEqual({ fontSize: 15 });
    expect(scaled.row).toBe(sheet.row);
  });
});

const makeListSheet = (colors: ThemeColors, reading: ReadingLayout) => ({
  title: { ...textStyles.subtitle, color: colors.textPrimary },
  row: { minHeight: reading.scale(lineHeight.listTitle) },
});

let renders: ReturnType<typeof makeListSheet>[] = [];
function Consumer() {
  const theme = useTheme();
  renders.push(useReadingThemedStyles(makeListSheet));
  return <>
    <TeammateGenerationLabel deviceId="device" botId="bot" generation={{ phase: 'replying', startedAt: 1 }} />
    <button onClick={() => void theme.setReadingScale('lg')}>lg</button>
    <button onClick={() => void theme.setReadingScale('md')}>md</button>
  </>;
}

describe('list styles follow the reading size setting', () => {
  let container: HTMLDivElement, root: Root;
  beforeEach(() => {
    renders = [];
    container = document.createElement('div');
    root = createRoot(container);
  });
  afterEach(() => act(() => root.unmount()));

  async function click(label: string) {
    const button = [...container.querySelectorAll('button')].find(node => node.textContent === label)!;
    await act(async () => button.click());
  }

  it('rescales text and text-bound layout when the size changes, reusing one sheet per size', async () => {
    await act(async () => root.render(<ThemeProvider><Consumer /></ThemeProvider>));
    const initial = renders.at(-1)!;
    expect(initial.title).toMatchObject({ fontSize: textStyles.subtitle.fontSize, lineHeight: textStyles.subtitle.lineHeight });
    expect(initial.row.minHeight).toBe(lineHeight.listTitle);

    await click('lg');
    const large = renders.at(-1)!;
    expect(large.title).toMatchObject({
      fontSize: textStyles.subtitle.fontSize * READING_SCALE_VALUES.lg,
      lineHeight: Math.round(textStyles.subtitle.lineHeight * READING_SCALE_VALUES.lg),
    });
    expect(large.row.minHeight).toBe(Math.round(lineHeight.listTitle * READING_SCALE_VALUES.lg));

    await click('md');
    expect(renders.at(-1)).toBe(initial);
    await click('lg');
    expect(renders.at(-1)).toBe(large);
  });

  it('keeps a running teammate preview at the same size as its idle preview', async () => {
    await act(async () => root.render(<ThemeProvider><Consumer /></ThemeProvider>));
    await click('md');
    expect(runningPreview.style).toMatchObject({ fontSize: typeScale.bodySmall, lineHeight: lineHeight.subtitle });
    await click('lg');
    expect(runningPreview.style).toMatchObject({
      fontSize: typeScale.bodySmall * READING_SCALE_VALUES.lg,
      lineHeight: Math.round(lineHeight.subtitle * READING_SCALE_VALUES.lg),
    });
  });
});

describe('main list surfaces use the reading-size styles', () => {
  const surfaces = [
    'src/session/HomeSurface.tsx',
    'src/session/HomeListVisuals.tsx',
    'src/session/HomeTeammatesSection.tsx',
    'src/session/HomeTeammateTasks.tsx',
    'src/session/CompanionListRow.tsx',
    'src/session/CompanionThreadIndex.tsx',
    'src/session/HomeChromeDrawer.tsx',
    'src/session/SettingsGroupRows.tsx',
    'src/session/TeammateGenerationLabel.tsx',
    'src/session/EarlierTasksFooter.tsx',
    'src/session/RemoteTaskSuggestions.tsx',
  ];

  it.each(surfaces)('%s', (path) => {
    const source = readFileSync(resolve(__dirname, '../..', path), 'utf8');
    expect(source).toContain('useReadingThemedStyles(');
    expect(source).not.toMatch(/\buseThemedStyles\(/);
  });
});
