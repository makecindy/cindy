import {
  isThemeDecorationHexColor,
  THEME_DECORATION_DEFAULTS as DEFAULTS,
  type ThemeDecorationColor,
  type ThemeRowStateDecoration,
  type ThemeSelectionDecoration,
  type ThemeSurfaceFrameDecoration,
} from '../../shared/themeDecorations';
import type { Theme } from './types';

/** Resolves a palette token for the theme being applied (theme-service owns the cascade). */
export type ThemeTokenResolver = (id: string) => string | null;

/**
 * Theme decorations projected as one generated stylesheet.
 *
 * Components only expose stable hooks (see `decorationHooks.ts`); every rule
 * here is built from validated numbers, path data and colors. Nothing listens
 * to pointer or selection events and nothing measures the DOM, so a decorated
 * theme costs one style recalculation on theme change and nothing afterwards.
 * The one exception is an opted-in selection glide (`decorationGlide.ts`),
 * which listens to input inside navigation panes and measures rows when the
 * selection moves. Built-in and loose themes never carry decorations and get
 * an empty sheet.
 */

const ROW = '[data-theme-decor="row"]';
const ROW_SELECTED = `${ROW}[data-theme-decor-state="selected"]`;
// `:has` covers rows whose focusable element is a child (plugin page rows).
const ROW_HOVER = `${ROW}:not([data-theme-decor-state="selected"]):is(:hover,:focus-visible,:has(:focus-visible))`;
const COMPOSER = '[data-theme-decor="composer"]';
/** A temporary overlay `decorationGlide.ts` slides between rows; it draws like a selected row. */
export const THEME_DECOR_GLIDER = 'data-theme-decor-glider';
/** Set on the landing row while the glider flies, so its own ornament waits. */
export const THEME_DECOR_GLIDING = 'data-theme-decor-gliding';
/** `rowRules` names the selected row's draw-in / fade `cindy-decor-row-selected-*`; the glide finishes them on landing. */
export const ROW_SELECTED_ANIMATION_PREFIX = 'cindy-decor-row-selected';
/** Editing keeps the palette's highlight so the caret and selection stay legible. */
const EDITABLE = '[contenteditable]:not([contenteditable="false"])';
const READ_ONLY_TEXT = `:where(:not(input,textarea,${EDITABLE},${EDITABLE} *))`;
const MOTION_ALLOWED = '@media (prefers-reduced-motion:no-preference)';
const MOTION_ROOT = ':root:not([data-cindy-reduced-motion="true"])';

// Conservative literal shapes; anything else falls back instead of reaching CSS.
const CSS_COLOR = /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([0-9a-zA-Z.,%\s/+-]*\)|[a-zA-Z]+)$/;

function isCssColor(value: string | null | undefined): value is string {
  if (!value || !CSS_COLOR.test(value.trim())) return false;
  const supports = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' ? CSS.supports : null;
  return supports ? supports('color', value.trim()) : true;
}

const ALIAS = /^var\(--([a-z][a-z0-9-]{0,63})\)$/;

/**
 * The literal color a token ends at, following `var(--other)` aliases (many
 * tokens are aliases, e.g. `chat-input-border`). HSL channel tokens and other
 * non-color values yield null.
 */
function resolveTokenColor(resolve: ThemeTokenResolver, id: string): string | null {
  const seen = new Set<string>();
  let current = id;
  while (!seen.has(current) && seen.size < 8) {
    seen.add(current);
    const value = resolve(current)?.trim();
    const alias = value ? ALIAS.exec(value) : null;
    if (!alias) return isCssColor(value) ? value : null;
    current = alias[1];
  }
  return null;
}

/** A CSS value that follows palette changes; tokens that do not end at a color fall back. */
export function decorationColorValue(resolve: ThemeTokenResolver, color: ThemeDecorationColor | undefined, fallback = 'currentColor'): string {
  if (!color) return fallback;
  if (isThemeDecorationHexColor(color)) return color;
  return resolveTokenColor(resolve, color) ? `var(--${color})` : fallback;
}

/**
 * A literal color for artwork baked into an image, where CSS variables cannot reach.
 * A palette with no usable color leaves the image's own opaque default text color.
 */
function literalColor(resolve: ThemeTokenResolver, color: ThemeDecorationColor | undefined): string {
  for (const candidate of [color, 'text-primary']) {
    if (!candidate) continue;
    if (isThemeDecorationHexColor(candidate)) return candidate;
    const value = resolveTokenColor(resolve, candidate);
    if (value) return value;
  }
  return 'currentColor';
}

type ArtMode = 'stretch' | 'tile' | 'slice';
/** Mask images read only alpha; this ink is never shown, so it is not an interface color. */
const MASK_INK = 'black';

interface Art {
  viewBox: readonly [number, number, number, number];
  paths?: readonly string[];
  fills?: readonly string[];
  strokeWidth?: number;
}

/**
 * `stretch` fills any box with a constant stroke; `tile` keeps the aspect ratio
 * for repeating; `slice` renders 1 unit = 1px so 9-slice corners stay intact.
 * `stroke` is a validated color literal, or `MASK_INK` for masks.
 */
export function decorationSvgUrl(art: Art, mode: ArtMode, stroke: string): string {
  const [x, y, w, h] = art.viewBox;
  const size = mode === 'stretch' ? 'preserveAspectRatio="none"' : `width="${w}" height="${h}"`;
  const scaling = mode === 'slice' ? '' : ' vector-effect="non-scaling-stroke"';
  const width = art.strokeWidth ?? DEFAULTS.strokeWidth;
  const body = (art.fills ?? []).map(d => `<path d="${d}" fill="${stroke}"/>`).join('')
    + (art.paths ?? []).map(d =>
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${scaling}/>`,
    ).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${w} ${h}" ${size}>${body}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

function rowMask(state: ThemeRowStateDecoration): string {
  if (state.placement === 'frame' && state.slice !== undefined) {
    return `-webkit-mask-box-image:${decorationSvgUrl(state, 'slice', MASK_INK)} ${state.slice} / ${state.slice}px stretch`;
  }
  if (state.placement === 'underline' && state.tile) {
    return `mask:${decorationSvgUrl(state, 'tile', MASK_INK)} 0 50% / auto 100% repeat-x`;
  }
  return `mask:${decorationSvgUrl(state, 'stretch', MASK_INK)} 0 0 / 100% 100% no-repeat`;
}

function rowBox(state: ThemeRowStateDecoration): string {
  if (state.placement === 'frame') return `inset:${state.inset ?? DEFAULTS.frameInset}px`;
  const inset = state.inset ?? DEFAULTS.underlineInset;
  return `left:${inset}px;right:${inset}px;bottom:${state.offset ?? DEFAULTS.underlineOffset}px;height:${state.height ?? DEFAULTS.underlineHeight}px`;
}

function rowArt(resolve: ThemeTokenResolver, state: ThemeRowStateDecoration): string {
  return `content:"";position:absolute;pointer-events:none;${rowBox(state)};background-color:${decorationColorValue(resolve, state.color)};${rowMask(state)}`;
}

function rowRules(resolve: ThemeTokenResolver, selector: string, name: string, state: ThemeRowStateDecoration): string[] {
  const rules = [`${selector}::after{${rowArt(resolve, state)}}`];
  const animations: string[] = [];
  if (state.revealMs) {
    rules.push(`@keyframes cindy-decor-${name}-reveal{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}`);
    animations.push(`cindy-decor-${name}-reveal ${state.revealMs}ms var(--motion-ease-out) both`);
  }
  if (state.fadeMs) {
    rules.push(`@keyframes cindy-decor-${name}-fade{from{opacity:${state.fadeFrom ?? 0}}to{opacity:1}}`);
    animations.push(`cindy-decor-${name}-fade ${state.fadeMs}ms var(--motion-ease-out) both`);
  }
  // Reduced motion (system or theme) shows the final state immediately.
  if (animations.length) rules.push(`${MOTION_ALLOWED}{${MOTION_ROOT} ${selector}::after{animation:${animations.join(',')}}}`);
  return rules;
}

function frameImage(resolve: ThemeTokenResolver, frame: ThemeSurfaceFrameDecoration): string {
  const url = decorationSvgUrl(frame, 'slice', literalColor(resolve, frame.color));
  return `border-image:${url} ${frame.slice} / ${frame.slice}px / ${frame.outset ?? 0}px stretch`;
}

function selectionRule(resolve: ThemeTokenResolver, selection: ThemeSelectionDecoration): string {
  if (selection.style === 'highlight') {
    const text = selection.color ? `;color:${decorationColorValue(resolve, selection.color)}` : '';
    return `${READ_ONLY_TEXT}::selection{background-color:${decorationColorValue(resolve, selection.background, 'var(--text-selection-bg)')}${text}}`;
  }
  const line = selection.style === 'wavy-underline' ? 'wavy' : 'solid';
  const thickness = selection.thickness ?? DEFAULTS.selectionThickness;
  return `${READ_ONLY_TEXT}::selection{background-color:${decorationColorValue(resolve, selection.background, 'transparent')};`
    + `text-decoration-line:underline;text-decoration-style:${line};text-decoration-color:${decorationColorValue(resolve, selection.color)};`
    + `text-decoration-thickness:${thickness}px;text-decoration-skip-ink:none;text-underline-offset:${Math.max(2, thickness + 1)}px}`;
}

export function serializeThemeDecorationCss(theme: Theme, resolve: ThemeTokenResolver): string {
  const decorations = theme.decorations;
  if (!decorations) return '';
  const rules: string[] = [];
  if (decorations.row?.hover) rules.push(...rowRules(resolve, ROW_HOVER, 'row-hover', decorations.row.hover));
  const selected = decorations.row?.selected;
  if (selected) rules.push(...rowRules(resolve, ROW_SELECTED, 'row-selected', selected));
  if (selected?.glideMs) {
    // The glider is a row-sized box carrying the same ornament; only its transform animates.
    rules.push(`[${THEME_DECOR_GLIDER}]{position:absolute;pointer-events:none;transform-origin:0 0}`);
    rules.push(`[${THEME_DECOR_GLIDER}]::after{${rowArt(resolve, selected)}}`);
    rules.push(`${ROW_SELECTED}[${THEME_DECOR_GLIDING}]::after{visibility:hidden}`);
  }
  const composer = decorations.composer;
  if (composer?.rest) rules.push(`${COMPOSER}{${frameImage(resolve, composer.rest)}}`);
  if (composer?.focus ?? composer?.rest) rules.push(`${COMPOSER}:focus-within{${frameImage(resolve, (composer.focus ?? composer.rest)!)}}`);
  if (decorations.selection) rules.push(selectionRule(resolve, decorations.selection));
  return rules.join('\n');
}
