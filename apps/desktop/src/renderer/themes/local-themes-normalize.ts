import { parseCssColor, relativeLuminance, toHex, type Rgb } from '../../shared/theme-import/color';
import { deriveUncheckedSwitchTrack } from '../../shared/theme-import/palette';
import { colorRegistry } from './color-registry';
import { filledButtonPressedFromHover } from './filledButtonStates';
import { dropLegacyLoginDefaults } from './loginLegacyDefaults';
import type { ThemeType } from './types';

const PER_SURFACE_PLACEHOLDER_KEYS = [
  'settings-input-placeholder',
  'chat-input-placeholder',
  'ask-input-placeholder',
  'plan-action-fb-placeholder',
] as const;

const CONNECTED_BADGE_KEY = 'settings-badge-connected';
const CONNECTED_BADGE_TEXT_KEY = 'settings-badge-connected-text';
const LEGACY_CONNECTED_BADGE_DEFAULT = 'var(--text-primary)';
const SWITCH_TRACK_OFF_KEY = 'switch-track-off';
const SWITCH_THUMB_OFF_KEY = 'switch-thumb-off';
const LEGACY_SWITCH_TRACK_KEY = 'border-default';
const LEGACY_SWITCH_THUMB_KEY = 'surface';
const UNCHECKED_SWITCH_SURFACE_KEYS = [
  'surface',
  'surface-elevated',
  'surface-card-ivory',
  'surface-hover',
  'surface-hover-soft',
] as const;

function parseThemeColor(colors: Record<string, string>, key: string): Rgb | null {
  const value = colors[key];
  return value === undefined ? null : parseCssColor(value);
}

function isRegistryDefaultSwitchValue(key: string, value: string): boolean {
  return (
    colorRegistry.resolveDefault(key, 'light') === value
    || colorRegistry.resolveDefault(key, 'dark') === value
  );
}

function normalizeUncheckedSwitchColors(
  colors: Record<string, string>,
): Record<string, string> {
  const track = colors[SWITCH_TRACK_OFF_KEY];
  const thumbOverride = colors[SWITCH_THUMB_OFF_KEY];
  const hasExplicitTrack =
    track !== undefined && !isRegistryDefaultSwitchValue(SWITCH_TRACK_OFF_KEY, track);
  const hasExplicitThumb =
    thumbOverride !== undefined
    && !isRegistryDefaultSwitchValue(SWITCH_THUMB_OFF_KEY, thumbOverride);
  if (hasExplicitTrack || hasExplicitThumb) {
    return colors;
  }

  const preferredTrack = parseThemeColor(colors, 'text-secondary');
  const thumb = parseThemeColor(colors, 'surface-on-card');
  if (!preferredTrack || !thumb) return colors;

  const surfaces: Rgb[] = [];
  for (const key of UNCHECKED_SWITCH_SURFACE_KEYS) {
    const surface = parseThemeColor(colors, key);
    if (!surface) return colors;
    surfaces.push(surface);
  }

  try {
    const track = deriveUncheckedSwitchTrack(
      preferredTrack,
      [...surfaces, thumb],
    );
    return {
      ...colors,
      [SWITCH_TRACK_OFF_KEY]: toHex(track),
      [SWITCH_THUMB_OFF_KEY]: toHex(thumb),
    };
  } catch {
    const legacyTrack = parseThemeColor(colors, LEGACY_SWITCH_TRACK_KEY);
    const legacyThumb = parseThemeColor(colors, LEGACY_SWITCH_THUMB_KEY);
    if (!legacyTrack || !legacyThumb) return colors;
    return {
      ...colors,
      [SWITCH_TRACK_OFF_KEY]: toHex(legacyTrack),
      [SWITCH_THUMB_OFF_KEY]: toHex(legacyThumb),
    };
  }
}

const LEGACY_ACCENT_HOVER_STATES = [
  { base: 'accent-cta-bg-pure', hover: 'button-cta-hover', pressed: 'button-cta-pressed' },
  { base: 'confirm-btn-primary-bg', hover: 'confirm-btn-primary-hover', pressed: 'confirm-btn-primary-pressed' },
] as const;

function resolveThemeRgb(
  colors: Record<string, string>,
  id: string,
  type: ThemeType | undefined,
  depth = 0,
): Rgb | null {
  const value = colors[id] ?? (type === undefined ? undefined : colorRegistry.resolveDefault(id, type));
  const alias = value?.trim().match(/^var\(--([a-z0-9-]+)\)$/)?.[1];
  if (alias && depth < 8) return resolveThemeRgb(colors, alias, type, depth + 1);
  return parseCssColor(value);
}

function bridgeLegacyAccentHover(
  colors: Record<string, string>,
  type: ThemeType | undefined,
): Record<string, string> {
  if (colors['accent-hover'] === undefined) return colors;
  const bridged: Record<string, string> = {};
  for (const { base, hover, pressed } of LEGACY_ACCENT_HOVER_STATES) {
    const hasHover = colors[hover] !== undefined;
    if (!hasHover) bridged[hover] = 'var(--accent-hover)';
    if (colors[pressed] !== undefined) continue;
    const baseRgb = resolveThemeRgb(colors, base, type);
    const hoverRgb = resolveThemeRgb(colors, hasHover ? hover : 'accent-hover', type);
    const lighter = baseRgb && hoverRgb && relativeLuminance(hoverRgb) > relativeLuminance(baseRgb);
    bridged[pressed] = filledButtonPressedFromHover(`var(--${hover})`, lighter ? 'lighter' : 'darker');
  }
  return Object.keys(bridged).length === 0 ? colors : { ...colors, ...bridged };
}

export function normalizeLocalThemeColors(
  colors: Record<string, string>,
  type?: ThemeType,
): Record<string, string> {
  let normalized = colors;
  const legacyConnectedBadge = colors[CONNECTED_BADGE_KEY];
  if (
    legacyConnectedBadge === LEGACY_CONNECTED_BADGE_DEFAULT &&
    colors[CONNECTED_BADGE_TEXT_KEY] === undefined
  ) {
    normalized = {
      ...colors,
      [CONNECTED_BADGE_KEY]: 'var(--card-status-done)',
      [CONNECTED_BADGE_TEXT_KEY]: legacyConnectedBadge,
    };
  }

  if (normalized['text-placeholder'] === undefined) {
    let seed: string | undefined;
    for (const key of PER_SURFACE_PLACEHOLDER_KEYS) {
      if (normalized[key] !== undefined) {
        seed = normalized[key];
        break;
      }
    }
    if (seed !== undefined) {
      const drop = new Set<string>(PER_SURFACE_PLACEHOLDER_KEYS);
      const next: Record<string, string> = {};
      for (const [key, value] of Object.entries(normalized)) {
        if (!drop.has(key)) next[key] = value;
      }
      next['text-placeholder'] = seed;
      normalized = next;
    }
  }

  const result = bridgeLegacyAccentHover(normalizeUncheckedSwitchColors(normalized), type);
  return type === undefined ? result : dropLegacyLoginDefaults(result, type);
}
