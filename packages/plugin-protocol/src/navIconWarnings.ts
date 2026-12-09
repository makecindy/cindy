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
const definitions = new Set(['defs', 'symbol', 'lineargradient', 'radialgradient', 'pattern', 'marker']);
const maxUseInstances = 4096;
const shapes = new Set(['path', 'circle', 'rect', 'ellipse', 'polyline', 'polygon', 'text', 'tspan', 'line']);
type Declared = { value: string; source: string };
type Finding = { color: string; ratio: number; scheme: Scheme; source: string; origin: 'explicit' | 'currentColor' | 'default'; prop: string; text: boolean; opacity: number };
const contextualColor = new Set(('currentcolor accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext field fieldtext graytext highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext activeborder activecaption appworkspace background buttonhighlight buttonshadow captiontext inactiveborder inactivecaption inactivecaptiontext infobackground infotext menu menutext scrollbar threeddarkshadow threedface threedhighlight threedlightshadow threedshadow window windowframe windowtext').split(' '));
const cssWide = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

export function stopPaintValueKind(prop: string, value: string): 'literal' | 'contextual' | 'invalid' {
  if (prop === 'stop-color' && color(value)) return 'literal';
  const tokens = tokenize({ css: value }).filter(t => t[0] !== TokenType.Whitespace && t[0] !== TokenType.Comment && t[0] !== TokenType.EOF);
  const first = tokens[0];
  if (tokens.length === 1 && first[0] === TokenType.Ident) {
    const name = first[4].value.toLowerCase();
    if (cssWide.has(name) || prop === 'stop-color' && (contextualColor.has(name) || color(name) || name.startsWith('-') || first[1].includes('\\'))) return 'contextual';
    return 'invalid';
  }
  if (prop === 'stop-color' && tokens.length === 1 && first[0] === TokenType.Hash && color('#' + first[4].value)) return 'contextual';
  if (prop === 'stop-opacity' && tokens.length === 1 && (first[0] === TokenType.Number || first[0] === TokenType.Percentage)) return 'literal';
  if (tokens.some(t => t[0] === TokenType.Function)) return 'contextual';
  return 'invalid';
}

function isStopPaint(prop: string) {
  return prop === 'stop-color' || prop === 'stop-opacity';
}

function mediaScheme(media: string): Scheme | undefined {
  const match = /^(?:(?:all|screen)\s+and\s+)?\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)$/i.exec(media.trim());
  return match?.[1].toLowerCase() as Scheme | undefined;
}

function ruleScope(sheet: Element, rule: postcss.Rule) {
  const conditions: string[] = [];
  const media = sheet.getAttribute('media')?.trim();
  if (media && media.toLowerCase() !== 'all') conditions.push(media);
  for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) {
    if (p.type === 'atrule') {
      if (p.name.toLowerCase() === 'media' && p.params.trim().toLowerCase() === 'all') continue;
      conditions.push(p.name.toLowerCase() === 'media' ? p.params : '@' + p.name + ' ' + p.params);
    } else if (p.type === 'rule') conditions.push('selector: ' + p.selector);
  }
  return conditions;
}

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
  const rules: { selectors: string[]; schemes: Scheme[]; unconditional: boolean; prop: string; value: string; important: boolean }[] = [];
  let hasDark = false;
  for (const sheet of elements.filter(el => el.tagName === 'style')) {
    const type = sheet.getAttribute('type')?.toLowerCase();
    if (type && type !== 'text/css') continue;
    try {
      const root = postcss.parse(sheet.textContent ?? '');
      if (root.nodes.some(node => node.type === 'atrule' && node.name.toLowerCase() === 'namespace')) continue;
      root.walkDecls(decl => {
        const rule = decl.parent;
        if (rule?.type !== 'rule') return;
        const conditions = ruleScope(sheet, rule);
        const schemes = (['light', 'dark'] as const).filter(scheme => conditions.every(condition => mediaScheme(condition) === scheme));
        if (!schemes.length) return;
        hasDark ||= schemes.length === 1 && schemes[0] === 'dark';
        const lower = decl.prop.toLowerCase();
        const prop = isStopPaint(lower) || opacities.has(lower) ? lower : decl.prop;
        if (isStopPaint(prop) && stopPaintValueKind(prop, decl.value) === 'invalid') return;
        if (paints.has(prop) || opacities.has(prop) || prop.startsWith('--')) {
          rules.push({ selectors: rule.selectors, schemes, unconditional: !conditions.length, prop, value: decl.value, important: !!decl.important });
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

function resolveVariable(value: string, computed: Map<string, Declared>) {
  const variable = value.match(/^var\(\s*(--[\w-]+)\s*\)$/);
  return variable ? computed.get(variable[1])?.value ?? value : value;
}

function opacityValue(computed: Map<string, Declared>, prop: string) {
  const value = computed.get(prop)?.value;
  if (value === undefined) return 1;
  const resolved = resolveVariable(value, computed).trim();
  if (!/^[+-]?(?:\d*\.\d+|\d+\.?\d*)(?:e[+-]?\d+)?%?$/i.test(resolved)) return 1;
  const n = parseFloat(resolved) / (resolved.endsWith('%') ? 100 : 1);
  return Math.min(1, Math.max(0, n));
}

function localGradient(value: string, byId: Map<string, Element>, withStops: Set<Element>) {
  const tokens = tokenize({ css: value }).filter(t => t[0] !== TokenType.Whitespace && t[0] !== TokenType.Comment);
  const first = tokens[0];
  const href = first?.[0] === TokenType.URL ? first[4].value
    : first?.[0] === TokenType.Function && first[4].value.toLowerCase() === 'url' &&
      tokens[1]?.[0] === TokenType.String && tokens[2]?.[0] === TokenType.CloseParen ? tokens[1][4].value : undefined;
  if (!href?.startsWith('#')) return;
  let target = byId.get(href.slice(1));
  const seen = new Set<Element>();
  while (target && (target.tagName === 'linearGradient' || target.tagName === 'radialGradient') && !seen.has(target)) {
    if (withStops.has(target)) return target;
    seen.add(target);
    const link = target.getAttribute('href') ?? target.getAttribute('xlink:href');
    target = link?.startsWith('#') ? byId.get(link.slice(1)) : undefined;
  }
}

function measure(value: string, scheme: Scheme, opacity: number) {
  const paint = color(value);
  if (!paint) return;
  const fg = paint.rgb();
  const effectiveOpacity = Math.min(1, fg.opacity) * opacity;
  if (!(effectiveOpacity > 0)) return;
  const bg = rgb(backgrounds[scheme]);
  const blend = (channel: 'r' | 'g' | 'b') => fg[channel] * effectiveOpacity + bg[channel] * (1 - effectiveOpacity);
  const a = luminance([blend('r'), blend('g'), blend('b')]);
  const b = luminance([bg.r, bg.g, bg.b]);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  return ratio < 3 && Number.isFinite(ratio) ? { ratio, opacity: effectiveOpacity } : undefined;
}

export function navIconWarnings(elements: Element[], file: string, changes: Set<string>, mayMaterializeStopPaint: boolean) {
  const { hasDark, rules } = readRules(elements);
  const findings = new Map<string, Finding>();
  const byId = new Map<string, Element>();
  const withStops = new Set<Element>();
  for (const el of elements) {
    const id = el.getAttribute('id');
    if (id && !byId.has(id)) byId.set(id, el);
    if (el.tagName === 'stop') withStops.add(el.parentNode as Element);
  }
  for (const scheme of ['light', 'dark'] as const) {
    const inherited = new Map<Element, Map<string, Declared>>();
    const hidden = new Map<Element, boolean>();
    const definitionOnly = new Map<Element, boolean>();
    const localStyles = new Map<Element, Map<string, Declared>>();
    const groupOpacity = new Map<Element, number>();
    const gradientOpacity = new Map<Element, number>();
    const samples: { el: Element; prop: string; finding: Pick<Finding, 'color' | 'source' | 'origin'>; paintOpacity: number }[] = [];
    for (const el of elements) {
      const computed = new Map<string, Declared>();
      const priorities = new Map<string, number>();
      for (const prop of [...paints, ...opacities]) {
        if (el.hasAttribute(prop)) computed.set(prop, { value: el.getAttribute(prop)!, source: `${describe(el)} 的 ${prop}` });
      }
      let defaultStopPaint = false;
      for (const rule of rules) {
        if (!rule.schemes.includes(scheme)) continue;
        const score = Math.max(...rule.selectors.map(s => specificity(s, el)));
        if (score < 0) continue;
        const priority = score + (rule.important ? 10000 : 0);
        if (priority < (priorities.get(rule.prop) ?? -1)) continue;
        priorities.set(rule.prop, priority);
        computed.set(rule.prop, { value: rule.value, source: `样式规则 ${rule.selectors.join(', ')} 的 ${rule.prop}` });
        if (rule.prop === 'stop-color') defaultStopPaint = rule.unconditional && stopPaintValueKind(rule.prop, rule.value) === 'literal';
      }
      const style = el.getAttribute('style');
      if (style) {
        try {
          postcss.parse(style).each(decl => {
            if (decl.type !== 'decl') return;
            const lower = decl.prop.toLowerCase();
            const prop = isStopPaint(lower) || opacities.has(lower) ? lower : decl.prop;
            if (isStopPaint(prop) && stopPaintValueKind(prop, decl.value) === 'invalid') return;
            const priority = 1000 + (decl.important ? 10000 : 0);
            if (priority < (priorities.get(prop) ?? -1)) return;
            priorities.set(prop, priority);
            computed.set(prop, { value: decl.value, source: `${describe(el)} 的 style 中的 ${prop}` });
          });
        } catch { }
      }
      localStyles.set(el, computed);
      if (mayMaterializeStopPaint && el.tagName === 'stop' && scheme === 'light' && defaultStopPaint && !style) {
        const paint = computed.get('stop-color')!.value;
        if (el.getAttribute('stop-color') !== paint) {
          el.setAttribute('stop-color', paint);
          changes.add('已将渐变颜色写入 <stop> 属性');
        }
      }
    }
    const contextFor = (el: Element, parent: Map<string, Declared> | undefined) => {
      const computed = new Map(parent);
      computed.delete('opacity');
      for (const [prop, decl] of localStyles.get(el) ?? []) computed.set(prop, decl);
      return computed;
    };
    const sample = (el: Element, computed: Map<string, Declared>, opacity: number) => {
      let props: string[];
      if (el.tagName === 'stop') props = ['stop-color'];
      else if (shapes.has(el.tagName)) props = el.tagName === 'line' ? ['stroke'] : ['stroke', 'fill'];
      else return;
      for (const prop of props) {
        const paintOpacity = prop === 'stop-color'
          ? opacityValue(computed, 'stop-opacity')
          : opacity * opacityValue(computed, prop + '-opacity');
        if (paintOpacity === 0) continue;
        const declared = computed.get(prop);
        let finding: Pick<Finding, 'color' | 'source' | 'origin'>;
        if (!declared) {
          if (prop === 'stroke') continue;
          finding = { color: '#000000', source: `${describe(el)} 的 ${prop}`, origin: 'default' };
        } else {
          const value = resolveVariable(declared.value, computed);
          if (value.toLowerCase() === 'currentcolor') {
            const current = computed.get('color');
            finding = current ? { color: current.value, source: current.source, origin: 'explicit' } : { color: '#000000', source: declared.source, origin: 'currentColor' };
          } else finding = { color: value, source: declared.source, origin: 'explicit' };
        }
        const gradient = prop !== 'stop-color' && localGradient(finding.color, byId, withStops);
        if (gradient) {
          gradientOpacity.set(gradient, Math.min(gradientOpacity.get(gradient) ?? 1, paintOpacity));
        } else samples.push({ el, prop, finding, paintOpacity });
      }
    }
    type Instance = { el: Element; parent: Map<string, Declared>; opacity: number; ancestors: Set<Element>; reference: boolean };
    const instances: Instance[] = [];
    const enqueue = (instance: Instance) => {
      if (instances.length < maxUseInstances && instance.opacity > 0 && !instance.ancestors.has(instance.el)) instances.push(instance);
    };
    const followUse = (el: Element, computed: Map<string, Declared>, opacity: number, ancestors: Set<Element>) => {
      const href = el.getAttribute('href') ?? el.getAttribute('xlink:href');
      const target = href?.startsWith('#') ? byId.get(href.slice(1)) : undefined;
      if (target) enqueue({ el: target, parent: computed, opacity, ancestors, reference: true });
    };
    for (const el of elements) {
      const parent = el.parentNode as Element;
      const computed = contextFor(el, inherited.get(parent));
      inherited.set(el, computed);
      const opacity = (groupOpacity.get(parent) ?? 1) * opacityValue(computed, 'opacity');
      groupOpacity.set(el, opacity);
      const skip = !!hidden.get(parent) || unpainted.has(el.tagName.toLowerCase());
      hidden.set(el, skip);
      const inDefinition = !!definitionOnly.get(parent) || definitions.has(el.tagName.toLowerCase());
      definitionOnly.set(el, inDefinition);
      if (skip) continue;
      if (el.tagName === 'stop') sample(el, computed, opacity);
      else if (!inDefinition && opacity > 0) {
        if (el.tagName === 'use') followUse(el, computed, opacity, new Set([el]));
        else sample(el, computed, opacity);
      }
    }
    for (const instance of instances) {
      const { el, parent, ancestors, reference } = instance;
      const tag = el.tagName.toLowerCase();
      if (unpainted.has(tag) || definitions.has(tag) && !(reference && tag === 'symbol')) continue;
      const computed = contextFor(el, parent);
      const opacity = instance.opacity * opacityValue(computed, 'opacity');
      if (opacity === 0) continue;
      const path = new Set(ancestors).add(el);
      if (tag === 'use') followUse(el, computed, opacity, path);
      else {
        sample(el, computed, opacity);
        for (const child of Array.from(el.childNodes)) {
          if (child.nodeType === 1) enqueue({ el: child as Element, parent: computed, opacity, ancestors: path, reference: false });
        }
      }
    }
    for (const { el, prop, finding, paintOpacity } of samples) {
      const opacity = prop === 'stop-color' ? paintOpacity * (gradientOpacity.get(el.parentNode as Element) ?? 0) : paintOpacity;
      const measurement = measure(finding.color, scheme, opacity);
      if (!measurement) continue;
      const key = [scheme, finding.origin, finding.origin === 'explicit' ? finding.color.toLowerCase() : '', finding.source].join('\n');
      const previous = findings.get(key);
      if (!previous || measurement.ratio < previous.ratio) findings.set(key, { ...finding, ...measurement, scheme, prop, text: el.tagName === 'text' || el.tagName === 'tspan' });
    }
  }
  const warnings: NavIconWarning[] = [];
  const undarkened = [...findings.values()].filter(f => !hasDark && f.scheme === 'dark' && f.origin === 'explicit');
  if (undarkened.length) {
    const props = [...new Set(undarkened.map(f => f.prop))].map(prop => `${prop}: #e5e7eb;`).join(' ');
    const items = undarkened.map(f => `${f.source} 为 ${f.color}，${opacityDescription(f.opacity)}在深色侧栏背景 ${backgrounds.dark} 上的对比度只有 ${f.ratio.toFixed(2)}:1，${visibility(f.ratio)}`);
    warnings.push({
      code: 'NAV_ICON_NO_DARK_SCHEME', file,
      message: `${file} 没有设置深色配色，深色模式会沿用浅色配色：${items.join('；')}。给这些图形加上 class="nav-mark"，再在 SVG 的 <style> 中加入：@media (prefers-color-scheme: dark) { .nav-mark { ${props} } }，换成的颜色与深色背景的对比度至少要达到 3:1。${undarkened.some(f => f.opacity < 1) ? '也可以提高有效不透明度，避免图形过淡。' : ''}`,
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

function opacityDescription(opacity: number) {
  if (opacity >= 1) return '';
  const percent = opacity * 100;
  return `有效不透明度为 ${percent < .01 ? '<0.01' : Number(percent.toFixed(2))}%，`;
}

function contrastMessage(f: Finding, file: string) {
  const mode = f.scheme === 'dark' ? '深色' : '浅色';
  const contrast = `${opacityDescription(f.opacity)}在${mode}侧栏背景 ${backgrounds[f.scheme]} 上的对比度只有 ${f.ratio.toFixed(2)}:1，${mode}模式下${visibility(f.ratio)}`;
  const darkFix = '在 <style> 的 @media (prefers-color-scheme: dark) 规则里为深色模式配一个更亮的颜色';
  const opacityHint = f.opacity < 1 ? '也可以提高有效不透明度，避免图形过淡。' : '';
  if (f.origin === 'currentColor') {
    return `${file} 中 ${f.source} 写的是 currentColor。导航图标按图片显示，currentColor 不会跟随 Cindy 的文字颜色，固定为黑色 #000000，${contrast}。请改用具体颜色，并${darkFix}。${opacityHint}`;
  }
  if (f.origin === 'default') {
    const shapeHint = f.prop === 'fill' && !f.text ? '如果这个图形只是线条，请加上 fill="none"；否则' : '';
    return `${file} 中 ${f.source} 没有设置，默认是黑色 #000000，${contrast}。${shapeHint}请写明颜色，并${darkFix}。${opacityHint}`;
  }
  const adjustment = f.scheme === 'dark'
    ? '请在 <style> 的 @media (prefers-color-scheme: dark) 规则里把它换成更亮的颜色'
    : '请把 SVG 默认配色里的这个颜色换成更暗的颜色';
  return `${file} 中 ${f.source} 为 ${f.color}，${contrast}。${adjustment}，对比度至少要达到 3:1。${opacityHint}`;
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
  type Declaration = { prop: string; value: string; important: boolean };
  type Block = { selectors: string[]; conditions: string[]; declarations: Declaration[] };
  const blocks: Block[] = [];
  const relevant = (prop: string) => /^(?:-(?:webkit|moz|o)-)?animation(?:-name|-duration|-iteration-count)?$/i.test(prop);
  const declarationsOf = (nodes: postcss.ChildNode[]): Declaration[] => nodes.flatMap(node =>
    node.type === 'decl' && relevant(node.prop) ? [{ prop: node.prop, value: node.value, important: !!node.important }] : []);
  for (const sheet of elements.filter(el => el.tagName === 'style')) {
    try {
      const root = postcss.parse(sheet.textContent ?? '');
      root.walkAtRules(keyframesRule, rule => { keyframes.add(rule.params.trim().replace(/^(['"])(.*)\1$/, '$2')); });
      root.walkRules(rule => {
        for (let p = rule.parent; p && p.type !== 'root'; p = p.parent) if (p.type === 'atrule' && keyframesRule.test(p.name)) return;
        const declarations = declarationsOf(rule.nodes);
        if (declarations.length) blocks.push({ selectors: rule.selectors, conditions: ruleScope(sheet, rule), declarations });
      });
    } catch { continue; }
  }
  if (!keyframes.size) return;
  let maxCount = 0;
  const complex = (selector: string) => selector !== '*' && selector !== ':root' && !/^(?:[a-z][\w-]*)?(?:[.#][\w-]+)*$/i.test(selector);
  type Ranked = { priority: number; order: number; lists: AnimationLists };
  let order = 0;
  const rank = (declarations: Declaration[], score: number): Ranked[] => declarations.map(declaration => ({
    priority: score + (declaration.important ? 10000 : 0), order: order++,
    lists: readAnimation([[declaration.prop, declaration.value]], keyframes),
  }));
  const prepared = blocks.map(block => ({
    ...block,
    ranked: rank(block.declarations, 0),
    extraScope: JSON.stringify(block.conditions.filter(condition => !mediaScheme(condition)).sort()),
  }));
  const record = (cascade: Ranked[]) => {
    const lists: AnimationLists = {};
    for (const entry of cascade.sort((a, b) => a.priority - b.priority || a.order - b.order)) Object.assign(lists, entry.lists);
    (lists.names ?? []).forEach((name, i) => {
      if (name === undefined || !keyframes.has(name)) return;
      const duration = lists.durations ? lists.durations[i % lists.durations.length] : 0;
      const count = lists.counts ? lists.counts[i % lists.counts.length] : 1;
      if (duration > 0 && count > 0) maxCount = Math.max(maxCount, count);
    });
  };
  for (const scheme of ['light', 'dark'] as const) {
    const active = prepared.filter(block => block.conditions.every(condition => !mediaScheme(condition) || mediaScheme(condition) === scheme));
    const complexRules = new Map<string, Ranked[]>();
    for (const block of active) {
      for (const selector of block.selectors.filter(complex)) {
        const key = JSON.stringify([selector, block.extraScope]);
        const entries = complexRules.get(key) ?? [];
        entries.push(...block.ranked);
        complexRules.set(key, entries);
      }
    }
    for (const entries of complexRules.values()) record(entries);
    for (const el of elements) {
      let inline: Ranked[] = [];
      const style = el.getAttribute('style');
      if (style) {
        try { inline = rank(declarationsOf(postcss.parse(style).nodes), 1000); } catch { }
      }
      const base: Ranked[] = [...inline];
      const conditional = new Map<string, Ranked[]>();
      for (const block of active) {
        const score = Math.max(...block.selectors.map(selector => specificity(selector, el)));
        if (score < 0) continue;
        const entries = block.ranked.map(entry => ({ ...entry, priority: entry.priority + score }));
        if (block.extraScope === '[]') base.push(...entries);
        else {
          const scoped = conditional.get(block.extraScope) ?? [];
          scoped.push(...entries);
          conditional.set(block.extraScope, scoped);
        }
      }
      record(base);
      for (const entries of conditional.values()) record([...base, ...entries]);
    }
  }
  if (!maxCount) return;
  const infinite = maxCount === Infinity;
  const playback = infinite ? '无限循环' : `播放 ${maxCount} 次后停止`;
  return {
    code: 'NAV_ICON_ANIMATION', file, infinite,
    message: `${file} 含有 CSS 动画（${playback}）。导航图标会一直显示在侧栏，上架审核时会重点检查动画是否干扰使用。建议只在表示状态时使用动画，并在 @media (prefers-reduced-motion: reduce) 里停止动画。`,
  };
}
