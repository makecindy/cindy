import { TokenType, tokenize } from '@csstools/css-tokenizer';
import { DOMParser, XMLSerializer, onWarningStopParsing, type Element } from '@xmldom/xmldom';
import postcss from 'postcss';
import { svgAttributes, svgElements } from './navIconProfile.js';
import { navIconWarnings, stopPaintValueKind, type NavIconWarning } from './navIconWarnings.js';

export type { NavIconWarning } from './navIconWarnings.js';

export const NAV_ICON_INPUT_BYTES = 64 * 1024;
const namespace = 'http://www.w3.org/2000/svg';
const graphics = new Set('path rect circle ellipse line polyline polygon text'.split(' '));
const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

export type NavIconResult =
  | { ok: true; svg: string; changes: string[]; warnings: NavIconWarning[] }
  | { ok: false; code: 'NAV_ICON_INPUT_TOO_LARGE' | 'NAV_ICON_MALFORMED' | 'NAV_ICON_INVALID_VIEWBOX' | 'NAV_ICON_NO_GRAPHICS' | 'NAV_ICON_TOO_LARGE'; reason: string };

type CssIssue = { reason: string; advice: string };

const externalCssUrl: CssIssue = {
  reason: '含有非文件内引用的 url()，导航图标只允许引用文件内的 #id',
  advice: '请移除外部资源引用，或使用 SVG 文件内的矢量图形。',
};
const invalidCssUrl: CssIssue = {
  reason: '含有无效的 url()，导航图标只允许引用文件内的 #id',
  advice: '请检查 url() 写法并移除外部资源引用。',
};

function unsafeCssIssue(css: string): CssIssue | undefined {
  if (css.includes('\\')) {
    return { reason: '含有 CSS 转义写法，导航图标不允许这种写法', advice: '请直接写出属性名和规则名。' };
  }
  const tokens = tokenize({ css }).filter(t => t[0] !== TokenType.Whitespace && t[0] !== TokenType.Comment);
  for (const [i, t] of tokens.entries()) {
    if (t[0] === TokenType.AtKeyword) {
      if (t[4].value.toLowerCase() === 'import') return { reason: '含有 @import，导航图标不允许导入外部样式', advice: '请移除 @import，只保留 SVG 文件内的样式。' };
      continue;
    }
    if (t[0] === TokenType.BadURL) return invalidCssUrl;
    if (t[0] === TokenType.BadString) return { reason: '含有无效的带引号字符串', advice: '请检查引号并改用不带引号的合法 CSS 写法。' };
    if (t[0] === TokenType.URL) {
      if (!/^#[^\s]+$/.test(t[4].value)) return externalCssUrl;
      continue;
    }
    const prev = tokens[i - 1];
    if (t[0] === TokenType.String) {
      if (prev?.[0] !== TokenType.Function || prev[4].value.toLowerCase() !== 'url') {
        const sample = /^[\p{L}\p{N} _.-]{1,40}$/u.test(t[4].value) ? '（' + JSON.stringify(t[4].value) + '）' : '';
        return { reason: '含有带引号的字符串' + sample + '，导航图标不允许这种写法', advice: '请改用不带引号的合法 CSS 写法后重试。' };
      }
      continue;
    }
    if (t[0] !== TokenType.Function || t[4].value.toLowerCase() !== 'url') continue;
    const target = tokens[i + 1];
    if (target?.[0] !== TokenType.String || tokens[i + 2]?.[0] !== TokenType.CloseParen) return invalidCssUrl;
    if (!/^#[^\s]+$/.test(target[4].value)) return externalCssUrl;
  }
}

function removedStyleMessage(issue: CssIssue, inline: boolean): string {
  return (inline ? 'style 属性中' : '<style> 中') + issue.reason + '。' +
    (inline ? '该 style 属性已被移除，其中的样式不会生效。' : '整段样式已被移除，其中的深色配色也不会生效。') + issue.advice;
}

function containsGraphic(root: Element, elements: Element[]): boolean {
  const byId = new Map<string, Element>();
  for (const el of elements) {
    const id = el.getAttribute('id');
    if (id && !byId.has(id)) byId.set(id, el);
  }
  const pending = [root];
  const seen = new Set<Element>();
  while (pending.length) {
    const el = pending.pop()!;
    if (seen.has(el)) continue;
    seen.add(el);
    if (graphics.has(el.tagName)) return true;
    if (el.tagName === 'use') {
      const href = el.getAttribute('href') ?? el.getAttribute('xlink:href');
      const target = href?.startsWith('#') ? byId.get(href.slice(1)) : undefined;
      if (target) pending.push(target);
    } else if (['svg', 'a', 'g', 'switch', 'symbol'].includes(el.tagName)) {
      for (const node of Array.from(el.childNodes)) {
        if (node.nodeType === 1 && node.nodeName !== 'symbol') pending.push(node as Element);
      }
    }
  }
  return false;
}

function normalizeDimensions(root: Element, changes: Set<string>): boolean {
  if (!root.hasAttribute('viewBox')) {
    const size = ['width', 'height'].map(key => root.getAttribute(key)?.trim().replace(/px$/i, '') ?? '');
    if (!size.every(x => numberPattern.test(x) && Number.isFinite(+x) && +x > 0)) return false;
    root.setAttribute('viewBox', '0 0 ' + size.map(Number).join(' '));
    changes.add('已将宽高转换为 viewBox');
  }
  const bounds = root.getAttribute('viewBox')!.trim().split(/\s*,\s*|\s+/);
  if (bounds.length !== 4 || !bounds.every(x => numberPattern.test(x) && Number.isFinite(+x)) || +bounds[2] <= 0 || +bounds[3] <= 0) return false;
  if (root.hasAttribute('width') || root.hasAttribute('height')) changes.add('已移除固定宽高');
  root.removeAttribute('width');
  root.removeAttribute('height');
  return true;
}

function moveStopStyle(el: Element, changes: Set<string>, hasStylesheet: boolean) {
  const inline = el.getAttribute('style');
  if (!inline) return;
  let declarations;
  try {
    declarations = postcss.parse(inline);
  } catch {
    el.removeAttribute('style');
    changes.add('已移除无效的 <stop> 行内样式');
    return;
  }
  if (declarations.nodes.some(node => node.type === 'decl' && node.prop.toLowerCase() === 'all')) return;
  for (const prop of ['stop-color', 'stop-opacity']) {
    const candidates = declarations.nodes.filter((node): node is postcss.Declaration => node.type === 'decl' && node.prop.toLowerCase() === prop);
    if (candidates.some(decl => stopPaintValueKind(prop, decl.value) === 'contextual')) continue;
    const valid = candidates.filter(decl => stopPaintValueKind(prop, decl.value) === 'literal');
    const winner = valid.filter(decl => decl.important).at(-1) ?? valid.at(-1);
    if (!winner || winner.important) continue;
    if (hasStylesheet && el.getAttribute(prop) === winner.value) continue;
    el.setAttribute(prop, winner.value);
    if (!hasStylesheet) for (const decl of candidates) decl.remove();
    changes.add('已将渐变色标的行内样式移到 <stop> 属性');
  }
  const rest = declarations.toString().trim();
  if (rest) el.setAttribute('style', rest);
  else el.removeAttribute('style');
}

export function sanitizeNavIconFile(bytes: Uint8Array, file: string): NavIconResult {
  if (bytes.byteLength > NAV_ICON_INPUT_BYTES) return { ok: false, code: 'NAV_ICON_INPUT_TOO_LARGE', reason: 'SVG 源文件超过 64 KiB，请先精简文件' };
  try {
    return sanitizeNavIcon(new TextDecoder('utf-8', { fatal: true }).decode(bytes), file);
  } catch {
    return { ok: false, code: 'NAV_ICON_MALFORMED', reason: '请将 SVG 保存为 UTF-8 编码' };
  }
}

export function sanitizeNavIcon(input: string, file = 'mainView.navIcon'): NavIconResult {
  if (Buffer.byteLength(input) > NAV_ICON_INPUT_BYTES) return { ok: false, code: 'NAV_ICON_INPUT_TOO_LARGE', reason: 'SVG 源文件超过 64 KiB，请先精简文件' };
  try {
    if (/<!DOCTYPE\b/i.test(input)) throw new Error();
    const doc = new DOMParser({ onError: onWarningStopParsing }).parseFromString(input, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.tagName !== 'svg' || root.namespaceURI !== namespace) throw new Error();
    const changes = new Set<string>();
    const elements: Element[] = [];
    let removedBitmap = false;
    const visit = (el: Element, preserveWhitespace: boolean) => {
      elements.push(el);
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (attr.name === 'xmlns' && attr.value === namespace) continue;
        if (attr.name === 'xmlns:xlink' && attr.value === 'http://www.w3.org/1999/xlink') continue;
        const allowedNamespace = !attr.namespaceURI ||
          (attr.name === 'xlink:href' && attr.namespaceURI === 'http://www.w3.org/1999/xlink') ||
          (attr.prefix === 'xml' && attr.namespaceURI === 'http://www.w3.org/XML/1998/namespace');
        const invalidAttribute = !allowedNamespace || !svgAttributes.has(name) || /^(?:xlink:)?href$/.test(name) && !/^#[^\s]+$/.test(attr.value);
        const cssIssue = invalidAttribute ? undefined : unsafeCssIssue(attr.value);
        if (invalidAttribute || cssIssue) {
          el.removeAttributeNode(attr);
          changes.add(name === 'style' && cssIssue ? removedStyleMessage(cssIssue, true) : '已移除属性 ' + attr.name);
        }
      }
      if (el.tagName === 'style') {
        el.textContent = el.textContent ?? '';
        return;
      }
      if (el.tagName === 'path' && el.hasAttribute('d')) {
        const d = el.getAttribute('d')!;
        const compact = d.trim().replace(/[\s,]+/g, ' ').replace(/\s*([MmZzLlHhVvCcSsQqTtAa])\s*/g, '$1').replace(/ (?=-)/g, '');
        if (compact !== d) { el.setAttribute('d', compact); changes.add('已压缩路径数据'); }
      }
      const preserve = preserveWhitespace || ['text', 'tspan', 'textPath', 'title', 'desc'].includes(el.tagName) || el.getAttribute('xml:space') === 'preserve';
      for (const child of Array.from(el.childNodes)) {
        let cssIssue: CssIssue | undefined;
        if (child.nodeType === 1) {
          const nested = child as Element;
          if (nested.namespaceURI === namespace && !nested.prefix && svgElements.has(nested.tagName.toLowerCase())) {
            cssIssue = nested.tagName === 'style' ? unsafeCssIssue(nested.textContent ?? '') : undefined;
            if (!cssIssue) {
              visit(nested, preserve);
              continue;
            }
          }
        } else if ((child.nodeType === 3 || child.nodeType === 4) && (preserve || child.textContent?.trim())) continue;
        el.removeChild(child);
        if (child.nodeType === 1 && (child as Element).localName?.toLowerCase() === 'image') removedBitmap = true;
        if (child.nodeType !== 3) changes.add(cssIssue ? removedStyleMessage(cssIssue, false) : '已移除 ' + child.nodeName);
      }
    };
    visit(root, false);
    if (!normalizeDimensions(root, changes)) return { ok: false, code: 'NAV_ICON_INVALID_VIEWBOX', reason: '请提供有效的 viewBox，或正数宽高' };
    if (!containsGraphic(root, elements)) {
      return { ok: false, code: 'NAV_ICON_NO_GRAPHICS', reason: removedBitmap
        ? '检测到嵌入的位图（<image>）。导航图标只支持矢量图形，请在设计软件中把图标导出为矢量 SVG，不要嵌入 PNG 或 JPG'
        : '清洗后没有图形，请添加路径或形状' };
    }
    const stylesheets = elements.filter(el => el.tagName === 'style');
    const mayMaterializeStopPaint = !stylesheets.some(el => (el.textContent ?? '').includes('['));
    if (mayMaterializeStopPaint) {
      for (const el of elements) if (el.tagName === 'stop') moveStopStyle(el, changes, stylesheets.length > 0);
    }
    const serializer = new XMLSerializer();
    const oversize = { ok: false, code: 'NAV_ICON_TOO_LARGE', reason: '清洗后的 SVG 仍超过 6144 字节，请精简路径' } as const;
    if (Buffer.byteLength(serializer.serializeToString(root)) > 6144) return oversize;
    const warnings = navIconWarnings(elements, file, changes, mayMaterializeStopPaint);
    const svg = serializer.serializeToString(root);
    if (Buffer.byteLength(svg) > 6144) return oversize;
    return { ok: true, svg, changes: [...changes], warnings };
  } catch {
    return { ok: false, code: 'NAV_ICON_MALFORMED', reason: 'SVG 解析失败，请检查 XML 格式及样式' };
  }
}
