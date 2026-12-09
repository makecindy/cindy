import type { Element } from '@xmldom/xmldom';
import { color, rgb } from 'd3-color';
import postcss from 'postcss';

const backgrounds = { light: '#eeeee9', dark: '#181818' } as const;
type Scheme = keyof typeof backgrounds;
export type NavIconWarning =
  | { code: 'NAV_ICON_NO_DARK_SCHEME'; file: string; message: string }
  | { code: 'NAV_ICON_LOW_CONTRAST'; file: string; message: string; color: string; ratio: number; scheme: Scheme; background: string };
const paints = new Set(['fill', 'stroke', 'stop-color', 'color', 'flood-color', 'lighting-color']);
const darkMedia = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i;

function luminance(channels: number[]) {
  const [r, g, b] = channels.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function specificity(selector: string, el: Element): number {
  if (selector === '*') return 0;
  if (selector === ':root') return el.tagName === 'svg' && el.parentNode?.nodeType === 9 ? 10 : -1;
  if (!/^(?:[a-z][\w-]*)?(?:[.#][\w-]+)*$/i.test(selector)) return -1;
  const tag = selector.match(/^[\w-]+/)?.[0];
  if (tag && tag !== el.tagName) return -1;
  let score = tag ? 1 : 0;
  for (const part of selector.match(/[.#][\w-]+/g) ?? []) {
    if (part[0] === '#') {
      if (part.slice(1) !== el.getAttribute('id')) return -1;
      score += 100;
    } else {
      if (!el.getAttribute('class')?.split(/\s+/).includes(part.slice(1))) return -1;
      score += 10;
    }
  }
  return score;
}

function readRules(elements: Element[]) {
  const rules: { selectors: string[]; scheme?: Scheme; prop: string; value: string; important: boolean }[] = [];
  let hasDark = false;
  for (const sheet of elements.filter(el => el.tagName === 'style')) {
    try {
      const root = postcss.parse(sheet.textContent ?? '');
      root.walkDecls(decl => {
        const rule = decl.parent;
        if (rule?.type !== 'rule') return;
        let scheme: Scheme | undefined;
        for (let p = rule.parent; p; p = p.type === 'root' ? undefined : p.parent) {
          if (p.type === 'atrule' && p.name.toLowerCase() === 'media') {
            if (darkMedia.test(p.params)) scheme = 'dark';
            else if (/prefers-color-scheme\s*:\s*light/i.test(p.params)) scheme = 'light';
          }
        }
        hasDark ||= scheme === 'dark';
        if (paints.has(decl.prop) || decl.prop.startsWith('--')) {
          rules.push({ selectors: rule.selectors, scheme, prop: decl.prop, value: decl.value, important: !!decl.important });
        }
      });
    } catch { continue; }
  }
  return { hasDark, rules };
}

export function navIconWarnings(elements: Element[], file: string, changes: Set<string>) {
  const warnings: NavIconWarning[] = [];
  const { hasDark, rules } = readRules(elements);
  if (!hasDark) warnings.push({ code: 'NAV_ICON_NO_DARK_SCHEME', file, message: file + ' 没有设置深色配色，深色模式会沿用浅色配色。给需要变色的图形加上 class="nav-mark"，再在 SVG 的 <style> 中加入：@media (prefers-color-scheme: dark) { .nav-mark { fill: #e5e7eb; } }。如果图标靠描边绘制，把示例中的 fill 换成 stroke。' });
  for (const scheme of ['light', 'dark'] as const) {
    const values = new Set<string>();
    const inherited = new Map<Element, Map<string, string>>();
    for (const el of elements) {
      const computed = new Map(inherited.get(el.parentNode as Element));
      const priorities = new Map<string, number>();
      for (const prop of paints) if (el.hasAttribute(prop)) computed.set(prop, el.getAttribute(prop)!);
      let defaultStopPaint = false;
      for (const rule of rules) {
        if (rule.scheme && rule.scheme !== scheme) continue;
        const score = Math.max(...rule.selectors.map(s => specificity(s, el)));
        if (score < 0) continue;
        const priority = score + (rule.important ? 10000 : 0);
        if (priority < (priorities.get(rule.prop) ?? -1)) continue;
        priorities.set(rule.prop, priority);
        computed.set(rule.prop, rule.value);
        if (rule.prop === 'stop-color') defaultStopPaint = !rule.scheme;
      }
      const style = el.getAttribute('style');
      if (style) {
        try {
          postcss.parse(style).walkDecls(decl => {
            if (decl.important || (priorities.get(decl.prop) ?? 0) < 10000) computed.set(decl.prop, decl.value);
          });
        } catch { }
      }
      inherited.set(el, computed);
      if (el.tagName === 'stop' && scheme === 'light' && defaultStopPaint && !style) {
        const paint = computed.get('stop-color')!;
        if (el.getAttribute('stop-color') !== paint) {
          el.setAttribute('stop-color', paint);
          changes.add('已将渐变颜色写入 <stop> 属性');
        }
      }
      let visiblePaints: string[];
      if (el.tagName === 'stop') visiblePaints = [computed.get('stop-color') ?? '#000000'];
      else if (el.tagName === 'feFlood') visiblePaints = [computed.get('flood-color') ?? '#000000'];
      else if (['path', 'circle', 'rect', 'ellipse', 'polyline', 'polygon', 'text', 'tspan', 'line'].includes(el.tagName)) {
        visiblePaints = [computed.get('stroke') ?? 'none'];
        if (el.tagName !== 'line') visiblePaints.push(computed.get('fill') ?? '#000000');
      } else continue;
      for (let paint of visiblePaints) {
        const variable = paint.match(/^var\(\s*(--[\w-]+)\s*\)$/);
        if (variable) paint = computed.get(variable[1]) ?? paint;
        values.add(paint.toLowerCase() === 'currentcolor' ? computed.get('color') ?? '#000000' : paint);
      }
    }
    for (const value of values) {
      const warning = contrastWarning(value, scheme, file);
      if (warning) warnings.push(warning);
    }
  }
  return warnings;
}

function contrastWarning(value: string, scheme: Scheme, file: string): NavIconWarning | undefined {
  const paint = color(value);
  if (!paint) return;
  const fg = paint.rgb();
  const bg = rgb(backgrounds[scheme]);
  const blend = (channel: 'r' | 'g' | 'b') => fg[channel] * fg.opacity + bg[channel] * (1 - fg.opacity);
  const a = luminance([blend('r'), blend('g'), blend('b')]);
  const b = luminance([bg.r, bg.g, bg.b]);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  if (ratio >= 3 || !Number.isFinite(ratio)) return;
  const mode = scheme === 'dark' ? '深色' : '浅色';
  const visibility = ratio < 1.5 ? '几乎看不见' : '可能看不清';
  const adjustment = scheme === 'dark'
    ? '请在 <style> 的 @media (prefers-color-scheme: dark) 规则里把它换成更亮的颜色'
    : '请把 SVG 默认配色里的这个颜色换成更暗的颜色，修改图形的 fill、stroke 或渐变 <stop> 的 stop-color';
  return {
    code: 'NAV_ICON_LOW_CONTRAST', file, color: value, ratio, scheme, background: backgrounds[scheme],
    message: `${file} 中的 ${value} 在${mode}侧栏背景 ${backgrounds[scheme]} 上的对比度只有 ${ratio.toFixed(2)}:1，${mode}模式下${visibility}。${adjustment}，对比度至少要达到 3:1。`,
  };
}
