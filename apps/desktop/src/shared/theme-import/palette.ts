import {
  compositeOver,
  contrastRatio,
  mix,
  relativeLuminance,
  toHex,
  toHslTriplet,
  toRgbaString,
  type Rgb,
} from './color';
import { UnsupportedThemePaletteError } from './errors';

export type ThemeTypeName = 'light' | 'dark';

export interface ThemePalette {
  surface: Rgb;
  elevated: Rgb;
  elevatedSoft: Rgb;
  hover: Rgb;
  chip: Rgb;
  border: Rgb;
  textPrimary: Rgb;
  textSecondary: Rgb;
  textTertiary: Rgb;
  textDisabled: Rgb;
  accentPrimary: Rgb;
  accentSoft: Rgb;
  accentDeep: Rgb;
  inputBg?: Rgb;
}

export interface MarkdownPalette {
  headings?: Array<Rgb | null | undefined>;
  strong?: Rgb | null;
}

const MARKDOWN_HEADING_TOKENS = [
  'md-h1-fg',
  'md-h2-fg',
  'md-h3-fg',
  'md-h4-fg',
  'md-h5-fg',
  'md-h6-fg',
] as const;

export const TEMPLATE_TOKEN_IDS: readonly string[] = [
  'surface',
  'surface-hsl',
  'surface-elevated',
  'surface-elevated-soft',
  'surface-card-ivory',
  'surface-chip',
  'surface-chip-alt',
  'surface-hover',
  'surface-hover-soft',
  'surface-hover-hsl',
  'surface-on-card',
  'border-default',
  'border-default-hsl',
  'border-shadcn-hsl',
  'border-transparent-mixed',
  'text-primary',
  'text-primary-on-dark',
  'text-primary-emphasis',
  'text-primary-inv',
  'text-primary-body-strong',
  'text-primary-hsl',
  'text-secondary',
  'text-secondary-cross',
  'text-secondary-mid',
  'text-tertiary',
  'text-tertiary-stone',
  'text-tertiary-mid',
  'text-tertiary-hsl',
  'text-disabled',
  'text-disabled-tertiary',
  'accent-cta-bg',
  'accent-cta-bg-pure',
  'accent-emphasis',
  'accent-soft',
  'accent-hover',
  'accent-pure-cta-fg',
  'status-badge-fg',
  'accent',
  'agent-actions-rail',
  'ask-checkbox-border',
  'background',
  'chat-input-chip-border',
  'chat-input-text',
  'color-primary',
  'confirm-bg',
  'confirm-btn-primary-bg',
  'confirm-btn-primary-text',
  'confirm-btn-secondary-border',
  'confirm-btn-secondary-hover',
  'confirm-btn-secondary-text',
  'confirm-title',
  'create-agent-control-bg',
  'create-agent-control-bg-hover',
  'create-agent-control-bg-pressed',
  'create-agent-control-border',
  'create-agent-control-icon',
  'create-agent-control-text',
  'create-agent-quick-card-bg',
  'create-agent-quick-card-bg-hover',
  'create-agent-quick-card-border',
  'create-agent-quick-card-icon',
  'create-agent-quick-card-icon-bg',
  'create-agent-quick-card-text',
  'create-agent-segment-inactive-text',
  'create-agent-segment-track-bg',
  'drop-overlay-bg',
  'file-chip-bg',
  'file-remove-bg',
  'info-700',
  'model-trigger-hover',
  'msg-link',
  'msg-scrollbar-hover',
  'muted',
  'muted-foreground',
  'perm-allow-btn-bg',
  'perm-allow-btn-text',
  'perm-allow-kbd-bg',
  'perm-allow-kbd-border',
  'perm-code-bg',
  'perm-item-selected-bg',
  'plan-outline-active-bg',
  'plan-toolbar-btn-hover-bg',
  'popover',
  'primary-foreground',
  'search-match-fg',
  'secondary',
  'send-btn-bg',
  'send-btn-icon',
  'settings-btn-primary-text',
  'settings-btn-secondary-hover-bg',
  'text-placeholder',
  'settings-integration-avatar-bg',
  'settings-logout-bg',
  'settings-menu-bg-hover',
  'settings-menu-bg-selected',
  'settings-source-link',
  'settings-theme-auto-dark',
  'switch-thumb-off',
  'switch-track-off',
  'sidebar-action-icon',
  'sidebar-item-active',
  'splash-bg',
  'splash-text',
  'splash-text-destructive',
  'splash-text-muted',
  'titlebar-icon',
  'tooltip-bg',
  'tooltip-text',
  'update-btn-border',
  'update-btn-text',
];

const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const BLACK: Rgb = { r: 0, g: 0, b: 0 };
const UNCHECKED_SWITCH_DERIVATION_TARGET = 3.2;
const RGB_SEARCH_STEPS = 255;

function minimumContrast(color: Rgb, against: readonly Rgb[]): number {
  return Math.min(...against.map((other) => contrastRatio(color, other)));
}

export function deriveUncheckedSwitchTrack(preferred: Rgb, against: readonly Rgb[]): Rgb {
  if (minimumContrast(preferred, against) >= UNCHECKED_SWITCH_DERIVATION_TARGET) return preferred;

  let best: { color: Rgb; distance: number; contrast: number } | null = null;
  for (const target of [BLACK, WHITE]) {
    for (let step = 1; step <= RGB_SEARCH_STEPS; step += 1) {
      const candidate = mix(preferred, target, step / RGB_SEARCH_STEPS);
      const candidateContrast = minimumContrast(candidate, against);
      if (candidateContrast < UNCHECKED_SWITCH_DERIVATION_TARGET) continue;

      const distance = (candidate.r - preferred.r) ** 2
        + (candidate.g - preferred.g) ** 2
        + (candidate.b - preferred.b) ** 2;
      if (
        best === null
        || distance < best.distance
        || (distance === best.distance && candidateContrast > best.contrast)
      ) {
        best = { color: candidate, distance, contrast: candidateContrast };
      }
      break;
    }
  }

  if (best) return best.color;
  throw new UnsupportedThemePaletteError(
    'Unable to derive unchecked Switch colors with 3.2:1 contrast',
  );
}

const ALLOW_KBD_TARGET = 4;
const ALLOW_KBD_OPACITY = 0.7;
const ALLOW_KBD_BORDER_EXTRA = 0.12;

export function allowKbdContrast(button: Rgb, text: Rgb, overlay: Rgb, alpha: number): number {
  const cap = compositeOver(overlay, alpha, button);
  return contrastRatio(
    compositeOver(text, ALLOW_KBD_OPACITY, button),
    compositeOver(cap, ALLOW_KBD_OPACITY, button),
  );
}

export function deriveAllowKbd(button: Rgb, text: Rgb): { bg: string; border: string } {
  const lightText = relativeLuminance(text) > relativeLuminance(button);
  const toward = lightText
    ? { color: WHITE, bg: 0.16, border: 0.3 }
    : { color: BLACK, bg: 0.08, border: 0.2 };
  const away = lightText ? BLACK : WHITE;
  const format = (color: Rgb, bg: number, border: number) => ({
    bg: `rgba(${color.r}, ${color.g}, ${color.b}, ${bg.toFixed(2)})`,
    border: `rgba(${color.r}, ${color.g}, ${color.b}, ${Math.min(1, border).toFixed(2)})`,
  });

  const towardContrast = allowKbdContrast(button, text, toward.color, toward.bg);
  const towardValue = format(toward.color, toward.bg, toward.border);
  if (towardContrast >= ALLOW_KBD_TARGET) return towardValue;

  let best = { contrast: towardContrast, value: towardValue };
  for (let step = 1; step <= 10; step += 1) {
    const alpha = step / 10;
    const contrast = allowKbdContrast(button, text, away, alpha);
    const value = format(away, alpha, alpha + ALLOW_KBD_BORDER_EXTRA);
    if (contrast >= ALLOW_KBD_TARGET) return value;
    if (contrast > best.contrast) best = { contrast, value };
  }
  return best.value;
}

export function buildThemeColorsFromPalette(
  palette: ThemePalette,
  type: ThemeTypeName,
  markdown?: MarkdownPalette,
): Record<string, string> {
  const dark = type === 'dark';
  const pick = <T>(darkValue: T, lightValue: T): T => (dark ? darkValue : lightValue);

  const surface = toHex(palette.surface);
  const elevated = toHex(palette.elevated);
  const elevatedSoft = toHex(palette.elevatedSoft);
  const hover = toHex(palette.hover);
  const chip = toHex(palette.chip);
  const border = toHex(palette.border);
  const textPrimary = toHex(palette.textPrimary);
  const textSecondary = toHex(palette.textSecondary);
  const textTertiary = toHex(palette.textTertiary);
  const textDisabled = toHex(palette.textDisabled);
  const accentPrimary = toHex(palette.accentPrimary);
  const accentSoft = toHex(palette.accentSoft);
  const accentDeep = toHex(palette.accentDeep);

  const surfaceHsl = toHslTriplet(palette.surface);
  const elevatedHsl = toHslTriplet(palette.elevated);
  const hoverHsl = toHslTriplet(palette.hover);
  const chipHsl = toHslTriplet(palette.chip);
  const borderHsl = toHslTriplet(palette.border);
  const textPrimaryHsl = toHslTriplet(palette.textPrimary);
  const textSecondaryHsl = toHslTriplet(palette.textSecondary);
  const textTertiaryHsl = toHslTriplet(palette.textTertiary);

  const defaultOnAccent = pick(palette.surface, WHITE);
  const MIN_CONTRAST = 3;
  const onAccentRgb = contrastRatio(palette.accentPrimary, defaultOnAccent) >= MIN_CONTRAST
    ? defaultOnAccent
    : (contrastRatio(palette.accentPrimary, WHITE) >= contrastRatio(palette.accentPrimary, BLACK)
      ? WHITE : BLACK);
  const onAccent = toHex(onAccentRgb);
  const allowKbd = deriveAllowKbd(palette.accentPrimary, onAccentRgb);
  const accentReadable = pick(accentSoft, accentDeep);
  const linkColor = pick(accentSoft, accentPrimary);
  const mutedIcon = pick(textDisabled, textTertiary);
  const inputBg = toHex(palette.inputBg ?? palette.surface);
  const liftsOffSurface = palette.inputBg !== undefined
    && toHex(palette.inputBg).toLowerCase() !== toHex(palette.surface).toLowerCase();
  const quickHover = toHex(liftsOffSurface ? palette.surface : palette.hover);
  const quickIconBg = liftsOffSurface
    ? toHex(palette.surface)
    : pick(toHex(palette.border), toHex(palette.chip));
  const switchThumbOffRgb = pick(palette.surface, palette.elevated);
  const switchTrackOff = toHex(deriveUncheckedSwitchTrack(palette.textSecondary, [
    palette.surface,
    palette.elevated,
    palette.hover,
    switchThumbOffRgb,
  ]));
  const switchThumbOff = toHex(switchThumbOffRgb);

  const colors: Record<string, string> = {
    surface,
    'surface-hsl': surfaceHsl,
    'surface-elevated': elevated,
    'surface-elevated-soft': pick(elevated, elevatedSoft),
    'surface-card-ivory': elevated,
    'surface-chip': chip,
    'surface-chip-alt': pick(chip, elevatedSoft),
    'surface-hover': hover,
    'surface-hover-soft': pick(hover, surface),
    'surface-hover-hsl': hoverHsl,
    'surface-on-card': pick(surface, elevated),
    'border-default': border,
    'border-default-hsl': borderHsl,
    'border-shadcn-hsl': borderHsl,
    'border-transparent-mixed': pick(border, 'transparent'),
    'text-primary': textPrimary,
    'text-primary-on-dark': textPrimary,
    'text-primary-emphasis': textPrimary,
    'text-primary-inv': textPrimary,
    'text-primary-body-strong': textPrimary,
    'text-primary-hsl': textPrimaryHsl,
    'text-secondary': textSecondary,
    'text-secondary-cross': textSecondary,
    'text-secondary-mid': textSecondary,
    'text-tertiary': textTertiary,
    'text-tertiary-stone': textTertiary,
    'text-tertiary-mid': textTertiary,
    'text-tertiary-hsl': textTertiaryHsl,
    'text-disabled': textDisabled,
    'text-disabled-tertiary': textDisabled,
    'accent-cta-bg': accentPrimary,
    'accent-cta-bg-pure': accentPrimary,
    'accent-emphasis': accentPrimary,
    'accent-soft': pick(accentSoft, accentDeep),
    'accent-hover': accentDeep,
    'accent-pure-cta-fg': onAccent,
    'status-badge-fg': '#1F1F1F',

    accent: hoverHsl,
    'agent-actions-rail': border,
    'ask-checkbox-border': mutedIcon,
    background: surfaceHsl,
    'chat-input-chip-border': border,
    'chat-input-text': textPrimary,
    'color-primary': textPrimary,
    'confirm-bg': elevated,
    'confirm-btn-primary-bg': accentPrimary,
    'confirm-btn-primary-text': onAccent,
    'confirm-btn-secondary-border': border,
    'confirm-btn-secondary-hover': pick(
      'rgba(255, 255, 255, 0.06)',
      'rgba(0, 0, 0, 0.06)',
    ),
    'confirm-btn-secondary-text': textPrimary,
    'confirm-title': textPrimary,
    'create-agent-control-bg': inputBg,
    'create-agent-control-bg-hover': quickHover,
    'create-agent-control-bg-pressed': pick(chip, hover),
    'create-agent-control-border': border,
    'create-agent-control-icon': textPrimary,
    'create-agent-control-text': textPrimary,
    'create-agent-quick-card-bg': inputBg,
    'create-agent-quick-card-bg-hover': quickHover,
    'create-agent-quick-card-border': border,
    'create-agent-quick-card-icon': textPrimary,
    'create-agent-quick-card-icon-bg': quickIconBg,
    'create-agent-quick-card-text': textPrimary,
    'create-agent-segment-inactive-text': pick(textTertiary, textSecondary),
    'create-agent-segment-track-bg': inputBg,
    'drop-overlay-bg': toRgbaString(palette.accentPrimary, 0.1),
    'file-chip-bg': pick(border, chip),
    'file-remove-bg': mutedIcon,
    'info-700': accentReadable,
    'model-trigger-hover': hover,
    'msg-link': linkColor,
    'msg-scrollbar-hover': mutedIcon,
    muted: chipHsl,
    'muted-foreground': textSecondaryHsl,
    'perm-allow-btn-bg': accentPrimary,
    'perm-allow-btn-text': onAccent,
    'perm-allow-kbd-bg': allowKbd.bg,
    'perm-allow-kbd-border': allowKbd.border,
    'perm-code-bg': pick(surface, elevatedSoft),
    'perm-item-selected-bg': chip,
    'plan-outline-active-bg': chip,
    'plan-toolbar-btn-hover-bg': hover,
    popover: elevatedHsl,
    'primary-foreground': pick(surfaceHsl, '0 0% 100%'),
    'search-match-fg': textPrimaryHsl,
    secondary: pick(elevatedHsl, chipHsl),
    'send-btn-bg': pick(textPrimary, surface),
    'send-btn-icon': pick(surface, textPrimary),
    'settings-btn-primary-text': onAccent,
    'settings-btn-secondary-hover-bg': hover,
    'text-placeholder': textDisabled,
    'settings-integration-avatar-bg': chip,
    'settings-logout-bg': chip,
    'settings-menu-bg-hover': hover,
    'settings-menu-bg-selected': chip,
    'settings-source-link': linkColor,
    'settings-theme-auto-dark': surface,
    'switch-thumb-off': switchThumbOff,
    'switch-track-off': switchTrackOff,
    'sidebar-action-icon': textTertiaryHsl,
    'sidebar-item-active': chipHsl,
    'splash-bg': surfaceHsl,
    'splash-text': textSecondaryHsl,
    'splash-text-destructive': textPrimaryHsl,
    'splash-text-muted': textTertiaryHsl,
    'titlebar-icon': textSecondaryHsl,
    'tooltip-bg': pick(surface, textPrimary),
    'tooltip-text': pick(textPrimary, surface),
    'update-btn-border': accentPrimary,
    'update-btn-text': accentPrimary,
  };

  MARKDOWN_HEADING_TOKENS.forEach((token, index) => {
    const value = markdown?.headings?.[index];
    if (value) colors[token] = toHex(value);
  });
  if (markdown?.strong) colors['md-strong-fg'] = toHex(markdown.strong);

  return colors;
}
