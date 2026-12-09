import { TokenType, tokenize, type CSSToken } from '@csstools/css-tokenizer';
import type { Element } from '@xmldom/xmldom';
import { color, rgb } from 'd3-color';
import postcss from 'postcss';

const backgrounds = { light: '#eeeee9', dark: '#181818' } as const;
type Scheme = keyof typeof backgrounds;
export type NavIconWarning =
  | { code: 'NAV_ICON_NO_DARK_SCHEME'; file: string; message: string }
  | { code: 'NAV_ICON_LOW_CONTRAST'; file: string; message: string; color: string; ratio: number; scheme: Scheme; background: string; source: string }
  | { code: 'NAV_ICON_ANIMATION'; file: string; message: string; infinite: boolean };
const paints = new Set(['fill', 'stroke', 'stop-color', 'color', 'flood-color', 'lighting-color']);
const opacities = new Set(['opacity', 'fill-opacity', 'stroke-opacity', 'stop-opacity']);
const unpainted = new Set(['mask', 'clippath', 'filter']);
const shapes = new Set(['path', 'circle', 'rect', 'ellipse', 'polyline', 'polygon', 'text', 'tspan', 'line']);
type Declared = { value: string; source: string };
type Finding = { color: string; ratio: number; scheme: Scheme; source: string; origin: 'explicit' | 'currentColor' | 'default'; prop: string; text: boolean };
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
        if (paints.has(decl.prop) || opacities.has(decl.prop) || decl.prop.startsWith('--')) {
          rules.push({ selectors: rule.selectors, scheme, prop: decl.prop, value: decl.value, important: !!decl.important });
        }
      });
    } catch { continue; }
  }
  return { hasDark, rules };
}

function describe(el: Element) {
  const id = el.getAttribute('id');
  const cls = el.getAttribute('class')?.trim().replace(/\s+/g, ' ');
  const offset = el.tagName === 'stop' ? el.getAttribute('offset') : null;
  return '<' + el.tagName + (id ? ` id="${id}"` : cls ? ` class="${cls}"` : offset ? ` offset="${offset}"` : '') + '>';
}

function isZero(value: string | undefined) {
  if (value === undefined) return false;
  const n = parseFloat(value);
  return Number.isFinite(n) && n <= 0;
}

function measure(value: string, scheme: Scheme) {
  const paint = color(value);
  if (!paint) return;
  const fg = paint.rgb();
  if (!(fg.opacity > 0)) return;
  const bg = rgb(backgrounds[scheme]);
  const blend = (channel: 'r' | 'g' | 'b') => fg[channel] * fg.opacity + bg[channel] * (1 - fg.opacity);
  const a = luminance([blend('r'), blend('g'), blend('b')]);
  const b = luminance([bg.r, bg.g, bg.b]);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return ratio < 3 && Number.isFinite(ratio) ? ratio : undefined;
}

export function navIconWarnings(elements: Element[], file: string, changes: Set<string>) {
  const { hasDark, rules } = readRules(elements);
  const findings = new Map<string, Finding>();
  for (const scheme of ['light', 'dark'] as const) {
    const inherited = new Map<Element, Map<string, Declared>>();
    const hidden = new Map<Element, boolean>();
    for (const el of elements) {
      const parent = el.parentNode as Element;
      const computed = new Map(inherited.get(parent));
      computed.delete('opacity');
      const priorities = new Map<string, number>();
      for (const prop of [...paints, ...opacities]) {
        if (el.hasAttribute(prop)) computed.set(prop, { value: el.getAttribute(prop)!, source: `${describe(el)} 的 ${prop}` });
      }
      let defaultStopPaint = false;
      for (const rule of rules) {
        if (rule.scheme && rule.scheme !== scheme) continue;
        const score = Math.max(...rule.selectors.map(s => specificity(s, el)));
        if (score < 0) continue;
        const priority = score + (rule.important ? 10000 : 0);
        if (priority < (priorities.get(rule.prop) ?? -1)) continue;
        priorities.set(rule.prop, priority);
        computed.set(rule.prop, { value: rule.value, source: `样式规则 ${rule.selectors.join(', ')} 的 ${rule.prop}` });
        if (rule.prop === 'stop-color') defaultStopPaint = !rule.scheme;
      }
      const style = el.getAttribute('style');
      if (style) {
        try {
          postcss.parse(style).walkDecls(decl => {
            if (decl.important || (priorities.get(decl.prop) ?? 0) < 10000) computed.set(decl.prop, { value: decl.value, source: `${describe(el)} 的 style 中的 ${decl.prop}` });
          });
        } catch { }
      }
      inherited.set(el, computed);
      const skip = !!hidden.get(parent) || unpainted.has(el.tagName.toLowerCase()) || isZero(computed.get('opacity')?.value);
      hidden.set(el, skip);
      if (el.tagName === 'stop' && scheme === 'light' && defaultStopPaint && !style) {
        const paint = computed.get('stop-color')!.value;
        if (el.getAttribute('stop-color') !== paint) {
          el.setAttribute('stop-color', paint);
          changes.add('已将渐变颜色写入 <stop> 属性');
        }
      }
      if (skip) continue;
      let props: string[];
      if (el.tagName === 'stop') props = ['stop-color'];
      else if (shapes.has(el.tagName)) props = el.tagName === 'line' ? ['stroke'] : ['stroke', 'fill'];
      else continue;
      for (const prop of props) {
        if (isZero(computed.get(prop === 'stop-color' ? 'stop-opacity' : prop + '-opacity')?.value)) continue;
        const declared = computed.get(prop);
        let finding: Pick<Finding, 'color' | 'source' | 'origin'>;
        if (!declared) {
          if (prop === 'stroke') continue;
          finding = { color: '#000000', source: `${describe(el)} 的 ${prop}`, origin: 'default' };
        } else {
          let value = declared.value;
          const variable = value.match(/^var\(\s*(--[\w-]+)\s*\)$/);
          if (variable) value = computed.get(variable[1])?.value ?? value;
          if (value.toLowerCase() === 'currentcolor') {
            const current = computed.get('color');
            finding = current ? { color: current.value, source: current.source, origin: 'explicit' } : { color: '#000000', source: declared.source, origin: 'currentColor' };
          } else finding = { color: value, source: declared.source, origin: 'explicit' };
        }
        const ratio = measure(finding.color, scheme);
        if (ratio === undefined) continue;
        const key = [scheme, finding.origin, finding.origin === 'explicit' ? finding.color.toLowerCase() : '', finding.source].join('\n');
        if (!findings.has(key)) findings.set(key, { ...finding, ratio, scheme, prop, text: el.tagName === 'text' || el.tagName === 'tspan' });
      }
    }
  }
  const warnings: NavIconWarning[] = [];
  const undarkened = [...findings.values()].filter(f => !hasDark && f.scheme === 'dark' && f.origin === 'explicit');
  if (undarkened.length) {
    const props = [...new Set(undarkened.map(f => f.prop))].map(prop => `${prop}: #e5e7eb;`).join(' ');
    const items = undarkened.map(f => `${f.source} 为 ${f.color}，在深色侧栏背景 ${backgrounds.dark} 上的对比度只有 ${f.ratio.toFixed(2)}:1，${visibility(f.ratio)}`);
    warnings.push({
      code: 'NAV_ICON_NO_DARK_SCHEME', file,
      message: `${file} 没有设置深色配色，深色模式会沿用浅色配色：${items.join('；')}。给这些图形加上 class="nav-mark"，再在 SVG 的 <style> 中加入：@media (prefers-color-scheme: dark) { .nav-mark { ${props} } }，换成的颜色与深色背景的对比度至少要达到 3:1。`,
    });
  }
  for (const f of findings.values()) {
    if (undarkened.includes(f)) continue;
    warnings.push({ code: 'NAV_ICON_LOW_CONTRAST', file, color: f.color, ratio: f.ratio, scheme: f.scheme, background: backgrounds[f.scheme], source: f.source, message: contrastMessage(f, file) });
  }
  const motion = animationWarning(elements, file);
  if (motion) warnings.push(motion);
  return warnings;
}

function visibility(ratio: number) {
  return ratio < 1.5 ? '几乎看不见' : '可能看不清';
}

function contrastMessage(f: Finding, file: string) {
  const mode = f.scheme === 'dark' ? '深色' : '浅色';
  const contrast = `在${mode}侧栏背景 ${backgrounds[f.scheme]} 上的对比度只有 ${f.ratio.toFixed(2)}:1，${mode}模式下${visibility(f.ratio)}`;
  const darkFix = '在 <style> 的 @media (prefers-color-scheme: dark) 规则里为深色模式配一个更亮的颜色';
  if (f.origin === 'currentColor') {
    return `${file} 中 ${f.source} 写的是 currentColor。导航图标按图片显示，currentColor 不会跟随 Cindy 的文字颜色，固定为黑色 #000000，${contrast}。请改用具体颜色，并${darkFix}。`;
  }
  if (f.origin === 'default') {
    const shapeHint = f.prop === 'fill' && !f.text ? '如果这个图形只是线条，请加上 fill="none"；否则' : '';
    return `${file} 中 ${f.source} 没有设置，默认是黑色 #000000，${contrast}。${shapeHint}请写明颜色，并${darkFix}。`;
  }
  const adjustment = f.scheme === 'dark'
    ? '请在 <style> 的 @media (prefers-color-scheme: dark) 规则里把它换成更亮的颜色'
    : '请把 SVG 默认配色里的这个颜色换成更暗的颜色';
  return `${file} 中 ${f.source} 为 ${f.color}，${contrast}。${adjustment}，对比度至少要达到 3:1。`;
}

type AnimationLists = { names?: (string | undefined)[]; durations?: number[]; counts?: number[] };
const keyframesRule = /^(?:-(?:webkit|moz|o)-)?keyframes$/i;

function cssLayers(value: string) {
  const layers: CSSToken[][] = [[]];
  let depth = 0;
  for (const token of tokenize({ css: value })) {
    if (token[0] === TokenType.Function || token[0] === TokenType.OpenParen) depth++;
    else if (token[0] === TokenType.CloseParen) depth = Math.max(0, depth - 1);
    else if (depth === 0 && token[0] === TokenType.Comma) layers.push([]);
    else if (depth === 0 && ![TokenType.Whitespace, TokenType.Comment, TokenType.EOF].includes(token[0])) layers.at(-1)!.push(token);
  }
  return layers;
}

function seconds(token: CSSToken) {
  if (token[0] !== TokenType.Dimension) return;
  const unit = token[4].unit.toLowerCase();
  return unit === 's' ? token[4].value : unit === 'ms' ? token[4].value / 1000 : undefined;
}

function iterations(token: CSSToken) {
  if (token[0] === TokenType.Number) return token[4].value;
  if (token[0] === TokenType.Ident && token[4].value.toLowerCase() === 'infinite') return Infinity;
}

function readAnimation(declarations: [string, string][], keyframes: Set<string>): AnimationLists {
  const lists: AnimationLists = {};
  for (const [rawProp, value] of declarations) {
    const prop = rawProp.toLowerCase().replace(/^-(?:webkit|moz|o)-/, '');
    const layers = cssLayers(value);
    if (prop === 'animation') {
      lists.names = layers.map(layer => layer.map(t => t[0] === TokenType.Ident || t[0] === TokenType.String ? t[4].value : undefined).find(name => name !== undefined && keyframes.has(name)));
      lists.durations = layers.map(layer => layer.map(seconds).find(time => time !== undefined) ?? 0);
      lists.counts = layers.map(layer => layer.map(iterations).find(count => count !== undefined) ?? 1);
    } else if (prop === 'animation-name') {
      lists.names = layers.map(layer => layer[0]?.[0] === TokenType.Ident || layer[0]?.[0] === TokenType.String ? layer[0][4].value as string : undefined);
    } else if (prop === 'animation-duration') {
      lists.durations = layers.map(layer => (layer[0] && seconds(layer[0])) ?? 0);
    } else if (prop === 'animation-iteration-count') {
      lists.counts = layers.map(layer => (layer[0] && iterations(layer[0])) ?? 1);
    }
  }
  return lists;
}

function animationWarning(elements: Element[], file: string): NavIconWarning | undefined {
  const keyframes = new Set<string>();
  const blocks: [string, string][][] = [];
  for (const sheet of elements.filter(el => el.tagName === 'style')) {
    try {
      const root = postcss.parse(sheet.textContent ?? '');
      root.walkAtRules(keyframesRule, rule => { keyframes.add(rule.params.trim().replace(/^(['"])(.*)\1$/, '$2')); });
      root.walkRules(rule => {
        for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule' && keyframesRule.test(p.name)) return;
        blocks.push(rule.nodes.filter(node => node.type === 'decl').map(decl => [decl.prop, decl.value]));
      });
    } catch { continue; }
  }
  for (const el of elements) {
    const style = el.getAttribute('style');
    if (!style) continue;
    try {
      const declarations: [string, string][] = [];
      postcss.parse(style).walkDecls(decl => { declarations.push([decl.prop, decl.value]); });
      blocks.push(declarations);
    } catch { continue; }
  }
  if (!keyframes.size) return;
  const parsed = blocks.map(block => readAnimation(block, keyframes));
  const anyDuration = Math.max(0, ...parsed.flatMap(lists => lists.durations ?? []));
  const anyCount = Math.max(1, ...parsed.flatMap(lists => lists.counts ?? []));
  const counts: number[] = [];
  for (const lists of parsed) {
    (lists.names ?? []).forEach((name, i) => {
      if (name === undefined || !keyframes.has(name)) return;
      const duration = lists.durations ? lists.durations[i % lists.durations.length] : anyDuration;
      const count = lists.counts ? lists.counts[i % lists.counts.length] : anyCount;
      if (duration > 0 && count > 0) counts.push(count);
    });
  }
  if (!counts.length) return;
  const infinite = counts.includes(Infinity);
  const playback = infinite ? '无限循环' : `播放 ${Math.max(...counts)} 次后停止`;
  return {
    code: 'NAV_ICON_ANIMATION', file, infinite,
    message: `${file} 含有 CSS 动画（${playback}）。导航图标会一直显示在侧栏，上架审核时会重点检查动画是否干扰使用。建议只在表示状态时使用动画，并在 @media (prefers-reduced-motion: reduce) 里停止动画。`,
  };
}
