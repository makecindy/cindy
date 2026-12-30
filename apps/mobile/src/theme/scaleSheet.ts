import type { ImageStyle, TextStyle, ViewStyle } from 'react-native';
import { scaleReadableFontSize, type ReadingLayout } from './readingLayout';

type AnyStyle = ViewStyle | TextStyle | ImageStyle;
type StyleRecord = Record<string, unknown>;

const COMPACT_SPACING_KEYS = [
  'padding',
  'paddingHorizontal',
  'paddingVertical',
  'paddingTop',
  'paddingBottom',
  'paddingLeft',
  'paddingRight',
  'paddingStart',
  'paddingEnd',
  'margin',
  'marginHorizontal',
  'marginVertical',
  'marginTop',
  'marginBottom',
  'marginLeft',
  'marginRight',
  'marginStart',
  'marginEnd',
  'gap',
  'rowGap',
  'columnGap',
] as const;

const READING_SAFE_SPACING_KEYS = [
  'padding',
  'paddingHorizontal',
  'marginHorizontal',
  'gap',
  'rowGap',
  'columnGap',
] as const;

const RADIUS_KEYS = [
  'borderRadius',
  'borderTopLeftRadius',
  'borderTopRightRadius',
  'borderBottomLeftRadius',
  'borderBottomRightRadius',
  'borderStartStartRadius',
  'borderStartEndRadius',
  'borderEndStartRadius',
  'borderEndEndRadius',
] as const;

const HEIGHT_KEYS = ['height', 'minHeight'] as const;
const WIDTH_KEYS = ['width', 'minWidth'] as const;

const MIN_SCALED_SPACING_THRESHOLD = 2;
const MIN_SCALED_RADIUS = 2;
const PILL_RADIUS_THRESHOLD = 500;
const MIN_SCALED_HEIGHT = 16;
const MAX_SCALED_HEIGHT = 96;
const COMPACT_TOUCH_CONTROL_THRESHOLD = 44;
const MIN_COMPACT_TOUCH_HEIGHT = 32;
const MIN_COMPACT_BOX_HEIGHT = 12;
const MIN_SCALED_WIDTH = 12;
const MAX_SCALED_WIDTH = 72;
const MIN_LINE_HEIGHT_RATIO = 1.15;

function scaleSpacing(value: number, multiplier: number): number {
  if (Math.abs(value) <= MIN_SCALED_SPACING_THRESHOLD) return value;
  return Math.round(value * multiplier);
}

function scaleRadius(value: number, multiplier: number): number {
  if (value <= MIN_SCALED_RADIUS || value >= PILL_RADIUS_THRESHOLD) return value;
  return Math.max(MIN_SCALED_RADIUS, Math.round(value * multiplier));
}

function scaleCompactHeight(value: number, multiplier: number): number {
  if (value < MIN_SCALED_HEIGHT || value > MAX_SCALED_HEIGHT) return value;
  const floor = value >= COMPACT_TOUCH_CONTROL_THRESHOLD ? MIN_COMPACT_TOUCH_HEIGHT : MIN_COMPACT_BOX_HEIGHT;
  return Math.max(floor, Math.round(value * multiplier));
}

function scaleCompactWidth(value: number, multiplier: number): number {
  if (value < MIN_SCALED_WIDTH || value > MAX_SCALED_WIDTH) return value;
  return Math.max(MIN_SCALED_WIDTH, Math.round(value * multiplier));
}

function scaleCompactEntry(entry: StyleRecord, multiplier: number): StyleRecord {
  let next: StyleRecord | null = null;
  const set = (key: string, value: number) => {
    if (entry[key] === value) return;
    if (!next) next = { ...entry };
    next[key] = value;
  };

  let scaledFont: number | null = null;
  if (typeof entry.fontSize === 'number') {
    scaledFont = scaleReadableFontSize(entry.fontSize, multiplier);
    set('fontSize', scaledFont);
  }
  if (typeof entry.lineHeight === 'number') {
    const rawLineHeight = Math.round(entry.lineHeight * multiplier);
    const minLineHeight = scaledFont === null ? rawLineHeight : Math.ceil(scaledFont * MIN_LINE_HEIGHT_RATIO);
    set('lineHeight', Math.max(minLineHeight, rawLineHeight));
  }

  for (const key of COMPACT_SPACING_KEYS) {
    const value = entry[key];
    if (typeof value === 'number') set(key, scaleSpacing(value, multiplier));
  }
  for (const key of RADIUS_KEYS) {
    const value = entry[key];
    if (typeof value === 'number') set(key, scaleRadius(value, multiplier));
  }

  let hasScaledHeight = false;
  for (const key of HEIGHT_KEYS) {
    const value = entry[key];
    if (typeof value === 'number' && value >= MIN_SCALED_HEIGHT && value <= MAX_SCALED_HEIGHT) {
      hasScaledHeight = true;
      set(key, scaleCompactHeight(value, multiplier));
    }
  }
  if (hasScaledHeight) {
    for (const key of WIDTH_KEYS) {
      const value = entry[key];
      if (typeof value === 'number') set(key, scaleCompactWidth(value, multiplier));
    }
  }

  return next ?? entry;
}

export function scaleSheetCompact<T extends { [K in keyof T]: AnyStyle }>(sheet: T, multiplier: number): T {
  if (multiplier >= 1) return sheet;
  let changed = false;
  const scaled = { ...sheet };
  for (const key of Object.keys(sheet) as (keyof T)[]) {
    const entry = sheet[key];
    if (!entry || typeof entry !== 'object') continue;
    const next = scaleCompactEntry(entry as StyleRecord, multiplier);
    if (next !== (entry as StyleRecord)) {
      scaled[key] = next as T[keyof T];
      changed = true;
    }
  }
  return changed ? scaled : sheet;
}

export function scaleReadingSheetCompact<T extends { [K in keyof T]: AnyStyle }>(sheet: T, reading: ReadingLayout): T {
  if (reading.multiplier === 1) return sheet;
  const compact = reading.multiplier < 1;
  let changed = false;
  const scaled = { ...sheet };
  for (const key of Object.keys(sheet) as (keyof T)[]) {
    const entry = sheet[key] as StyleRecord;
    if (!entry || typeof entry !== 'object') continue;
    let next: StyleRecord | null = null;
    const set = (prop: string, value: number) => {
      if (entry[prop] === value) return;
      if (!next) next = { ...entry };
      next[prop] = value;
    };
    let scaledFont: number | null = null;
    if (typeof entry.fontSize === 'number') {
      scaledFont = scaleReadableFontSize(entry.fontSize, reading.multiplier);
      set('fontSize', scaledFont);
    }
    if (typeof entry.lineHeight === 'number') {
      const rawLineHeight = reading.scale(entry.lineHeight);
      const minLineHeight = compact && scaledFont !== null ? Math.ceil(scaledFont * MIN_LINE_HEIGHT_RATIO) : rawLineHeight;
      set('lineHeight', Math.max(minLineHeight, rawLineHeight));
    }
    if (compact) {
      for (const prop of READING_SAFE_SPACING_KEYS) {
        const value = entry[prop];
        if (typeof value === 'number') set(prop, scaleSpacing(value, reading.multiplier));
      }
      for (const prop of RADIUS_KEYS) {
        const value = entry[prop];
        if (typeof value === 'number') set(prop, scaleRadius(value, reading.multiplier));
      }
    }
    if (next) {
      scaled[key] = next as T[keyof T];
      changed = true;
    }
  }
  return changed ? scaled : sheet;
}
