import { TokenType, tokenize } from '@csstools/css-tokenizer';
import { DOMParser, XMLSerializer, onWarningStopParsing, type Element } from '@xmldom/xmldom';
import postcss from 'postcss';
import { svgAttributes, svgElements } from './navIconProfile.js';
import { navIconWarnings } from './navIconWarnings.js';

export const NAV_ICON_INPUT_BYTES = 64 * 1024;
const namespace = 'http://www.w3.org/2000/svg';
const graphics = new Set('path rect circle ellipse line polyline polygon text use'.split(' '));
const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

export type NavIconResult =
  | { ok: true; svg: string; changes: string[]; warnings: string[] }
  | { ok: false; code: 'input_size' | 'xml' | 'view_box' | 'no_graphic' | 'output_size'; reason: string };

function unsafeCss(css: string): boolean {
  const tokens = tokenize({ css }).filter(t => t[0] !== TokenType.Whitespace && t[0] !== TokenType.Comment);
  return tokens.some((t, i) => {
    if (t[0] === TokenType.AtKeyword) return t[4].value.toLowerCase() === 'import';
    if (t[0] === TokenType.BadURL || t[0] === TokenType.BadString) return true;
    if (t[0] === TokenType.URL) return !/^#[^\s]+$/.test(t[4].value);
    const prev = tokens[i - 1];
    if (t[0] === TokenType.String) return prev?.[0] !== TokenType.Function || prev[4].value.toLowerCase() !== 'url';
    if (t[0] !== TokenType.Function || t[4].value.toLowerCase() !== 'url') return false;
    const target = tokens[i + 1];
    return target?.[0] !== TokenType.String || !/^#[^\s]+$/.test(target[4].value) || tokens[i + 2]?.[0] !== TokenType.CloseParen;
  });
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

function moveStopStyle(el: Element, changes: Set<string>) {
  const inline = el.getAttribute('style');
  if (!inline) return;
  const declarations = postcss.parse(inline);
  declarations.walkDecls(/^stop-(color|opacity)$/i, decl => {
    if (decl.important) return;
    el.setAttribute(decl.prop.toLowerCase(), decl.value);
    decl.remove();
    changes.add('已将渐变色标的行内样式移到 <stop> 属性');
  });
  const rest = declarations.toString().trim();
  if (rest) el.setAttribute('style', rest);
  else el.removeAttribute('style');
}

export function sanitizeNavIcon(input: string, file = 'mainView.navIcon'): NavIconResult {
  if (Buffer.byteLength(input) > NAV_ICON_INPUT_BYTES) return { ok: false, code: 'input_size', reason: 'SVG 源文件超过 64 KiB，请先精简文件' };
  try {
    if (/<!DOCTYPE\b/i.test(input)) throw new Error();
    const doc = new DOMParser({ onError: onWarningStopParsing }).parseFromString(input, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.tagName !== 'svg' || root.namespaceURI !== namespace) throw new Error();
    const changes = new Set<string>();
    const elements: Element[] = [];
    const visit = (el: Element, preserveWhitespace: boolean) => {
      elements.push(el);
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (attr.name === 'xmlns' && attr.value === namespace) continue;
        if (attr.name === 'xmlns:xlink' && attr.value === 'http://www.w3.org/1999/xlink') continue;
        const allowedNamespace = !attr.namespaceURI ||
          (attr.name === 'xlink:href' && attr.namespaceURI === 'http://www.w3.org/1999/xlink') ||
          (attr.prefix === 'xml' && attr.namespaceURI === 'http://www.w3.org/XML/1998/namespace');
        if (!allowedNamespace || !svgAttributes.has(name) || /^(?:xlink:)?href$/.test(name) && !/^#[^\s]+$/.test(attr.value) || unsafeCss(attr.value)) {
          el.removeAttributeNode(attr);
          changes.add('已移除属性 ' + attr.name);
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
      if (el.tagName === 'stop') moveStopStyle(el, changes);
      const preserve = preserveWhitespace || ['text', 'tspan', 'textPath', 'title', 'desc'].includes(el.tagName) || el.getAttribute('xml:space') === 'preserve';
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 1) {
          const nested = child as Element;
          if (nested.namespaceURI === namespace && !nested.prefix && svgElements.has(nested.tagName.toLowerCase()) &&
              !(nested.tagName === 'style' && unsafeCss(nested.textContent ?? ''))) {
            visit(nested, preserve);
            continue;
          }
        } else if ((child.nodeType === 3 || child.nodeType === 4) && (preserve || child.textContent?.trim())) continue;
        el.removeChild(child);
        if (child.nodeType !== 3) changes.add('已移除 ' + child.nodeName);
      }
    };
    visit(root, false);
    if (!normalizeDimensions(root, changes)) return { ok: false, code: 'view_box', reason: '请提供有效的 viewBox，或正数宽高' };
    if (!elements.some(el => graphics.has(el.tagName))) return { ok: false, code: 'no_graphic', reason: '清洗后没有图形，请添加路径或形状' };
    const svg = new XMLSerializer().serializeToString(root);
    if (Buffer.byteLength(svg) > 6144) return { ok: false, code: 'output_size', reason: '清洗后的 SVG 仍超过 6144 字节，请精简路径' };
    return { ok: true, svg, changes: [...changes], warnings: navIconWarnings(elements, file) };
  } catch {
    return { ok: false, code: 'xml', reason: 'SVG 解析失败，请检查 XML 格式及样式' };
  }
}
