import pigment from '../components/settings/usage/watercolor/wash.png';
import {
  CHAT_DECORATION_SLOTS,
  CONTROL_DECORATION_SLOTS,
  MARK_DECORATION_SLOTS,
  USAGE_DECORATION_SLOTS,
  type ThemeMarkDecoration,
  isThemeDecorationHexColor,
  THEME_DECORATION_DEFAULTS as DEFAULTS,
  type ThemeDecorationColor,
  type ThemeRowStateDecoration,
  type ThemeSelectionDecoration,
  type ThemeSurfaceFrameDecoration,
} from '../../shared/themeDecorations';
import type { Theme } from './types';

export type ThemeTokenResolver = (id: string) => string | null;

const ROW = '[data-theme-decor="row"]';
const ROW_SELECTED = `${ROW}[data-theme-decor-state="selected"]`;
const ROW_HOVER = `${ROW}:not([data-theme-decor-state="selected"]):is(:hover,:focus-visible,:has(:focus-visible))`;
const COMPOSER = '[data-theme-decor="composer"]';
export const THEME_DECOR_GLIDER = 'data-theme-decor-glider';
export const THEME_DECOR_GLIDING = 'data-theme-decor-gliding';
export const ROW_SELECTED_ANIMATION_PREFIX = 'cindy-decor-row-selected';
const EDITABLE = '[contenteditable]:not([contenteditable="false"])';
const READ_ONLY_TEXT = `:where(:not(input,textarea,${EDITABLE},${EDITABLE} *))`;
const MOTION_ALLOWED = '@media (prefers-reduced-motion:no-preference)';
const MOTION_ROOT = ':root:not([data-cindy-reduced-motion="true"])';

const CSS_COLOR = /^(?:#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([0-9a-zA-Z.,%\s/+-]*\)|[a-zA-Z]+)$/;

function isCssColor(value: string | null | undefined): value is string {
  if (!value || !CSS_COLOR.test(value.trim())) return false;
  const supports = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' ? CSS.supports : null;
  return supports ? supports('color', value.trim()) : true;
}

const ALIAS = /^var\(--([a-z][a-z0-9-]{0,63})\)$/;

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

export function decorationColorValue(resolve: ThemeTokenResolver, color: ThemeDecorationColor | undefined, fallback = 'currentColor'): string {
  if (!color) return fallback;
  if (isThemeDecorationHexColor(color)) return color;
  return resolveTokenColor(resolve, color) ? `var(--${color})` : fallback;
}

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
const MASK_INK = 'black';

interface Art {
  viewBox: readonly [number, number, number, number];
  paths?: readonly string[];
  fills?: readonly string[];
  strokeWidth?: number;
}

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

const surfaceSelectors = {
  userBubble: '[data-theme-decor="userBubble"]',
  planStep: '[data-theme-plan-state="in_progress"]',
  planCard: '[data-theme-decor="planCard"]',
  attachmentChip: '[data-theme-decor="attachmentChip"]',
  messageEdit: '[data-theme-decor="messageEdit"]',
  planPill: '[data-plan-pill-trigger]:is(:hover,:focus-visible,[aria-expanded="true"])',
  effortPopover: '[data-theme-effort-popover]',
} as const;

const markTargets = {
  checkboxCheck: ['[data-theme-decor="checkboxCheck"]:checked:not(:indeterminate)::after', 'checkbox'],
  checkboxMixed: ['[data-theme-decor="checkboxCheck"]:indeterminate::after', 'checkbox'],
  checkboxCircle: ['[data-check-circle-mark]::before', 'overlay'],
  circleCheck: ['[data-check-circle-mark][data-checked="true"]::after', 'overlay'],
  switchThumb: ['.cindy-switch-thumb::after', 'overlay'],
  switchFill: ['.cindy-switch::before', 'overlay'],
  sliderThumb: ['[data-theme-decor="sliderThumb"]::before', 'overlay'],
  sliderTrack: [':is(.cindy-slider-track,[data-effort-track])::before', 'overlay'],
  sliderFill: [':is(.cindy-slider-fill,[data-effort-fill])::before', 'overlay'],
  sliderTick: ['[data-effort-stop]', 'mask'],
  tabUnderline: ['[data-underline-tabs-ink]', 'paint'],
  sendButton: ['[data-send-action="send"] :is(.composer-send-face,[data-theme-send-face])', 'paint'],
  sendRing: ['.composer-send-ring', 'paint'],
  sendStop: ['[data-send-icon="stop"]::before', 'icon'],
  sendPlane: ['[data-theme-send-kind]:not([data-theme-send-kind="save"]) [data-send-icon="plane"]::before', 'icon'],
  railSelection: [':is([data-theme-rail-mark][data-theme-decor-state="selected"],[data-theme-rail-glider])::after', 'overlay'],
  toolbarCircle: ['[data-composer-mark="circle"][data-composer-choice]::before', 'overlay'],
  toolbarFrame: ['[data-composer-mark="frame"][data-composer-choice]::before', 'overlay'],
  toolbarHover: ['[data-composer-mark]:is(:hover,:focus-visible):not([data-composer-choice],:disabled,[aria-disabled="true"])::after', 'underline'],
  primaryButton: ['[data-button-variant]:is(:hover,:focus-visible):not(:disabled)::after', 'overlay'],
  segmentedSelection: ['.cindy-segmented-plate::before', 'overlay'],
  navTick: ['[data-theme-nav-tick]', 'mask'],
  planDivider: ['[data-inline-plan-divider]::before', 'divider'],
  planProgress: ['[data-inline-plan-progress-fill]', 'mask'],
  quotaSeparator: ['[data-quota-separator]', 'mask'],
  effortDot: ['[data-composer-effort-dot]', 'paint'],
  statWash: ['.usage-paper-stat > :first-child::before', 'wash'],
  heatmapDay: ['[data-usage-mark="usage-heatmap-day"]', 'mask'],
  tokenBar: ['[data-usage-mark="usage-token-bar"]:not(:empty)', 'mask'],
  planActive: ['[data-theme-icon="plan-active"]::before', 'icon'],
  planDone: ['[data-theme-icon="plan-check"]::before', 'icon'],
  planPending: ['[data-theme-icon="plan-pending"]::before', 'icon'],
  planList: ['[data-theme-icon="plan-list-todo"]::before', 'icon'],
  planExpand: ['[data-theme-icon="plan-chevron-right"]::before', 'icon'],
  planCollapse: ['[data-theme-icon="plan-chevron-down"]::before', 'icon'],
  workGroup: ['[data-theme-icon="work-layers"]::before', 'icon'],
  workingDirectoryIcon: ['[data-theme-icon="working-directory"]::before', 'icon'],
  toolbarPlus: ['[data-theme-icon="composer-plus"]::before', 'icon'],
  voiceOutline: ['[data-voice-input-button]::before', 'overlay'],
  toolbarMic: ['[data-theme-icon="composer-mic"]::before', 'icon'],
  toolbarChevron: ['[data-theme-icon="composer-chevron-down"]::before', 'icon'],
  permissionAsk: [':is([data-theme-icon="perm-default"],[data-theme-icon="perm-ask"])::before', 'icon'],
  permissionBypass: ['[data-theme-icon="perm-bypassPermissions"]::before', 'icon'],
  permissionPlan: ['[data-theme-icon="perm-plan"]::before', 'icon'],
  permissionEdit: ['[data-theme-icon="perm-acceptEdits"]::before', 'icon'],
  permissionAuto: ['[data-theme-icon="perm-auto"]::before', 'icon'],
  permissionFollow: ['[data-theme-icon="perm-followLast"]::before', 'icon'],
} as const;

const markBox = {
  divider: 'content:"";position:absolute;inset:0 0 auto;height:3px;pointer-events:none',
  checkbox: 'content:"";position:absolute;inset:0;pointer-events:none',
  overlay: 'content:"";position:absolute;inset:0;pointer-events:none',
  icon: 'content:"";position:absolute;inset:0;pointer-events:none',
  wash: 'content:"";position:absolute;inset:auto -4px 0;height:.55em;z-index:-1;opacity:.45;pointer-events:none',
  underline: 'content:"";position:absolute;inset:auto 2px 0;height:4px;pointer-events:none',
  paint: '',
  mask: '',
};

const markBase: Partial<Record<keyof typeof markTargets, string>> = {
  checkboxCheck: '[data-theme-decor="checkboxCheck"]:checked:not(:indeterminate){position:relative;appearance:none;border:1px solid currentColor;border-radius:3px}',
  checkboxMixed: '[data-theme-decor="checkboxCheck"]:indeterminate{position:relative;appearance:none;border:1px solid currentColor;border-radius:3px}',
  checkboxCircle: '[data-check-circle-mark]{position:relative;border-color:transparent}',
  circleCheck: '[data-check-circle-mark]{position:relative}[data-check-circle-mark][data-checked="true"]>svg{visibility:hidden}',
  switchFill: '.cindy-switch{--switch-fill:0%}.cindy-switch[data-state="checked"]{--switch-fill:100%;background:var(--switch-track-off)}.cindy-switch::before{clip-path:inset(0 calc(100% - var(--switch-drag-fill,var(--switch-fill))) 0 0)}.cindy-switch[data-pencil-hover][data-state="unchecked"]::before{clip-path:inset(0 0 0 50%);opacity:.25}',
  switchThumb: '.cindy-switch-thumb{position:relative}',
  sliderTrack: '.cindy-slider-track{position:relative}.cindy-slider-track,[data-effort-track]{background:transparent}',
  sliderFill: '.cindy-slider-fill,[data-effort-fill]{background:transparent!important}',
  sliderThumb: '.cindy-slider-thumb{position:relative}.cindy-slider-thumb,[data-effort-thumb]{box-shadow:none}',
  tabUnderline: '[data-underline-tabs-ink]{display:block;height:4px;transition:transform var(--motion-base),width var(--motion-base)}[data-underline-tabs] [aria-selected="true"]{border-bottom-color:transparent}',
  railSelection: ':is([data-theme-rail-mark][data-theme-decor-state="selected"],[data-theme-rail-glider])::after{-webkit-mask-box-image:none;inset:-2px}',
  primaryButton: '[data-button-variant]{position:relative}',
  toolbarCircle: '[data-composer-mark]{position:relative}',
  toolbarFrame: '[data-composer-mark]{position:relative}',
  toolbarHover: '[data-composer-mark]{position:relative}',
  planActive: '[data-theme-icon="plan-active"] [data-plan-step-light-dot]{visibility:hidden}',
  planDivider: '[data-inline-plan-divider]{position:relative;border-top-color:transparent}',
  sendRing: '.composer-send-ring{border:0}.composer-send:is([data-settling="true"],[data-send-action="stop"]) .composer-send-ring{opacity:1;transform:none}.composer-send[data-send-action="stop"] .composer-send-beam{visibility:hidden}',
  segmentedSelection: '.cindy-segmented-plate{background:transparent;box-shadow:none}',
  voiceOutline: '[data-voice-input-button]{position:relative}[data-voice-input-button]::before{opacity:.35}[data-voice-input-button]:is(:hover,:focus-visible,[aria-pressed="true"])::before{opacity:1}',
  sendStop: '[data-send-icon="stop"]{background:transparent}',
  navTick: '[data-message-nav-index]:nth-child(even) [data-theme-nav-tick]{rotate:-3deg}[data-message-nav-index]:focus-visible [data-theme-nav-tick]{background:var(--text-primary);opacity:1!important}',
  sliderTick: '[data-effort-stop]:nth-child(even){rotate:-9deg}',
  workGroup: '[data-theme-icon="work-layers"]{display:inline-flex;width:14px;height:14px}',
  statWash: '.usage-paper-stat{isolation:isolate}.usage-paper-stat>:first-child{position:relative;align-self:flex-start}',
};

function appendMarkRules(rules: string[], resolve: ThemeTokenResolver, key: keyof typeof markTargets, art?: ThemeMarkDecoration) {
  if (!art) return;
  const [target, kind] = markTargets[key];
  const mask = (frame: Art) => decorationSvgUrl(frame, 'stretch', MASK_INK);
  const texture = art.texture === 'watercolor' ? `,url("${pigment}") center/100% 100% no-repeat;mask-composite:intersect` : '';

  const fallback = key === 'sliderTrack' ? 'var(--slider-track)' :
    key === 'sliderFill' ? 'var(--theme-effort-color,var(--slider-fill))' :
    key === 'switchFill' ? 'var(--switch-track-on)' :
    key === 'sendButton' ? 'var(--send-btn-bg)' : 'currentColor';
  const paint = kind === 'mask' && !art.color ? '' : `background-color:${decorationColorValue(resolve, art.color, fallback)};`;
  const host = target.replace(/::(?:before|after)$/, '');
  const replaceIcon = kind === 'icon' ? `${host}{position:relative}${host}>svg{visibility:hidden}` : '';
  let css = (markBase[key] ?? '') + replaceIcon;
  css += `${target}{${markBox[kind]};${paint}mask:${mask(art)} center/100% 100% no-repeat${texture}}`;
  if (art.redraw?.length) {
    const frames = [art, ...art.redraw];
    const animation = 'theme-redraw-' + key;
    const steps = frames.map((frame, i) => `${Math.round(100 * i / frames.length)}%{mask-image:${mask(frame)}${art.texture ? `,url("${pigment}")` : ''}}`).join('');
    const active = ':is([data-pressed="true"],[data-dragging="true"],[data-settling="true"],[data-send-action="stop"],:active)';
    css += `@keyframes ${animation}{${steps}}@media (prefers-reduced-motion:no-preference){:root:not([data-app-hidden]):not([data-cindy-reduced-motion="true"]) ${active} ${target}{animation:${animation} ${key === 'sendRing' ? 960 : 540}ms steps(1,end) infinite}}`;
  }
  if (key === 'switchFill' && art.redraw?.length) {
    css += `@media (prefers-reduced-motion:no-preference){:root:not([data-app-hidden]):not([data-cindy-reduced-motion="true"]) .cindy-switch:has([data-dragging])::before{animation:theme-redraw-switchFill 720ms steps(1,end) infinite}}`;
  }
  if (key === 'circleCheck' || key === 'checkboxCheck' || key === 'planDone') {
    const visibleCheck = key === 'planDone' ? `[data-theme-plan-live] ${target}` : target;
    css += `@keyframes theme-check-write{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0)}}@media (prefers-reduced-motion:no-preference){:root:not([data-app-hidden]):not([data-cindy-reduced-motion="true"]) ${visibleCheck}{animation:theme-check-write 190ms ease-out both}}`;
  }
  if (key === 'tabUnderline') css += '@media (prefers-reduced-motion:reduce){[data-underline-tabs-ink]{transition:none}}[data-cindy-reduced-motion="true"] [data-underline-tabs-ink]{transition:none}';
  rules.push(`@media (forced-colors:none){${css}}`);
}

export function serializeThemeDecorationCss(theme: Theme, resolve: ThemeTokenResolver): string {
  const decorations = theme.decorations;
  if (!decorations) return '';
  const rules: string[] = [];
  for (const key of CONTROL_DECORATION_SLOTS) {
    // The compact rail overrides the shared selected-row frame below.
    if (key !== 'railSelection') appendMarkRules(rules, resolve, key, decorations.controls?.[key]);
  }
  for (const key of MARK_DECORATION_SLOTS) appendMarkRules(rules, resolve, key, decorations.marks?.[key]);
  for (const key of USAGE_DECORATION_SLOTS) appendMarkRules(rules, resolve, key, decorations.usage?.[key]);
  for (const key of CHAT_DECORATION_SLOTS) {
    const frame = decorations.chat?.[key];
    if (frame) rules.push(`@media (forced-colors:none){${surfaceSelectors[key]}{${frameImage(resolve, frame)}}}`);
  }
  if (decorations.row) rules.push('@layer base{:where([data-theme-decor="row"]){position:relative}}');
  if (decorations.row?.hover) rules.push(...rowRules(resolve, '[data-menu-row=""]:not([data-disabled],[data-state="checked"]):is([data-highlighted],[data-menu-active],:hover,:focus-visible)', 'menu-hover', decorations.row.hover));
  if (decorations.row?.selected) rules.push(...rowRules(resolve, '[data-menu-row=""]:not([data-disabled]):is([data-state="checked"],[aria-selected="true"])', 'menu-selected', decorations.row.selected));
  if (decorations.row?.hover) {
    const hover = decorations.row.hover;
    const selector = hover.extent === 'label'
      ? `:is(${ROW_HOVER}:not(:has([data-theme-row-label])),${ROW_HOVER} [data-theme-row-label])`
      : ROW_HOVER;
    if (hover.extent) rules.push('[data-theme-row-label]{position:relative}');
    rules.push(...rowRules(resolve, selector, 'row-hover', hover));
  }
  const selected = decorations.row?.selected;
  if (selected) rules.push(...rowRules(resolve, ROW_SELECTED, 'row-selected', selected));
  if (selected?.glideMs) {
    rules.push(`[${THEME_DECOR_GLIDER}]{position:absolute;pointer-events:none;transform-origin:0 0}`);
    rules.push(`[${THEME_DECOR_GLIDER}]::after{${rowArt(resolve, selected)}}`);
    rules.push(`${ROW_SELECTED}[${THEME_DECOR_GLIDING}]::after{visibility:hidden}`);
  }
  const composer = decorations.composer;
  if (composer?.rest) rules.push(`${COMPOSER}{${frameImage(resolve, composer.rest)}}`);
  if (composer?.focus ?? composer?.rest) rules.push(`${COMPOSER}:focus-within{${frameImage(resolve, (composer.focus ?? composer.rest)!)}}`);
  if (decorations.selection) rules.push(selectionRule(resolve, decorations.selection));
  if (decorations.controls?.railSelection) appendMarkRules(rules, resolve, 'railSelection', decorations.controls.railSelection);
  return rules.join('\n');
}
