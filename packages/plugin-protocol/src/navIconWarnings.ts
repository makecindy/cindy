import type { Element } from '@xmldom/xmldom';
import { color, rgb } from 'd3-color';
import postcss, { type Declaration } from 'postcss';

const backgrounds = { light: '#eeeee9', dark: '#181818' } as const;
type Scheme = keyof typeof backgrounds;
const paints = new Set(['fill', 'stroke', 'stop-color', 'color', 'flood-color', 'lighting-color']);
const darkMedia = /\(\s*prefers-color-scheme\s*:\s*dark\s*\)/i;

function luminance(channels: number[]) {
  const [r, g, b] = channels.map(channel => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function selectorMatches(selector: string, el: Element) {
  if (selector === '*') return true;
  if (selector.startsWith('.')) return el.getAttribute('class')?.split(/\s+/).includes(selector.slice(1));
  if (selector.startsWith('#')) return el.getAttribute('id') === selector.slice(1);
  return selector === el.tagName;
}

export function navIconWarnings(elements: Element[], file: string) {
  const warnings = new Set<string>();
  const rules: { selectors: string[]; dark: boolean; prop: string; value: string }[] = [];
  let hasDark = false;
  for (const sheet of elements.filter(el => el.tagName === 'style')) {
    try {
      const root = postcss.parse(sheet.textContent ?? '');
      root.walkDecls(decl => {
        const rule = decl.parent;
        if (!paints.has(decl.prop) || rule?.type !== 'rule') return;
        let dark = false;
        for (let p = rule.parent; p; p = p.type === 'root' ? undefined : p.parent) {
          if (p.type === 'atrule' && p.name === 'media' && darkMedia.test(p.params)) dark = true;
        }
        hasDark ||= dark;
        rules.push({ selectors: rule.selectors, dark, prop: decl.prop, value: decl.value });
      });
    } catch { continue; }
  }
  if (!hasDark) warnings.add(file + ' 没有设置深色配色，深色模式会沿用相同颜色。请在 <style> 中添加 @media (prefers-color-scheme: dark)，为图形指定深色背景下清晰的 fill 或 stroke。');
  for (const scheme of ['light', 'dark'] as const) {
    const values = new Set<string>();
    for (const el of elements) {
      const byProperty = new Map([...paints].flatMap(prop => el.hasAttribute(prop) ? [[prop, el.getAttribute(prop)!] as const] : []));
      for (const rule of rules) {
        if ((!rule.dark || scheme === 'dark') && rule.selectors.some(s => selectorMatches(s, el))) byProperty.set(rule.prop, rule.value);
      }
      const style = el.getAttribute('style');
      if (style) {
        try {
          postcss.parse(style).walkDecls((decl: Declaration) => { if (paints.has(decl.prop)) byProperty.set(decl.prop, decl.value); });
        } catch { continue; }
      }
      for (const v of byProperty.values()) values.add(v);
    }
    for (const value of values) {
      const warning = contrastWarning(value, scheme, file);
      if (warning) warnings.add(warning);
    }
  }
  return [...warnings];
}

function contrastWarning(value: string, scheme: Scheme, file: string) {
  const paint = color(value);
  if (!paint) return;
  const fg = paint.rgb();
  const bg = rgb(backgrounds[scheme]);
  const blend = (channel: 'r' | 'g' | 'b') => fg[channel] * fg.opacity + bg[channel] * (1 - fg.opacity);
  const a = luminance([blend('r'), blend('g'), blend('b')]);
  const b = luminance([bg.r, bg.g, bg.b]);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  if (ratio < 3) return `${file} 中的 ${value} 在${scheme === 'dark' ? '深色' : '浅色'}侧栏背景 ${backgrounds[scheme]} 上的对比度仅为 ${ratio.toFixed(2)}:1，图形可能看不清。请为该模式换用更${scheme === 'dark' ? '亮' : '暗'}的颜色，使对比度达到 3:1。`;
}
