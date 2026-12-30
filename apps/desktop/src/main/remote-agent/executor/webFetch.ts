import { SsrFBlockedError } from '@cindy/browser-control-runtime/ssrf-runtime';

import { textResult, type ToolResult } from './files';

export type GuardedFetch = (
  url: string,
  init: RequestInit,
  beforeDispatch: () => void | Promise<void>,
  approval?: { targetUrl: string; allowHttp?: boolean; allowPrivateNetwork?: boolean },
) => Promise<{ response: Response; release: () => Promise<void> }>;

const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
export const WEB_FETCH_PAGE_CHARS = 40_000;
const MAX_LINK_SEGMENT_CHARS = 1_024;
const MAX_LINK_NON_ASCII_SEGMENT_CHARS = 256;
const MAX_LINK_EXPANSION_CHARS = 32 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface WebFetchRequest {
  url: URL;
  startIndex: number;
  allowPrivateNetwork: boolean;
  signal?: AbortSignal;
}

function sameSite(a: URL, b: URL): boolean {
  const host = (url: URL) => url.hostname.replace(/^www\./i, '').toLowerCase();
  return host(a) === host(b) && a.port === b.port;
}

function upgraded(url: URL, allowHttp: boolean): URL {
  if (allowHttp || url.protocol !== 'http:') return url;
  const next = new URL(url.href);
  next.protocol = 'https:';
  return next;
}

async function readBody(response: Response): Promise<{ bytes: Buffer; cut: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: Buffer.alloc(0), cut: false };
  const chunks: Buffer[] = [];
  let size = 0;
  let cut = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = MAX_BODY_BYTES - size;
      if (value.byteLength > room) {
        chunks.push(Buffer.from(value.subarray(0, room)));
        size += room;
        cut = true;
        break;
      }
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { bytes: Buffer.concat(chunks, size), cut };
}

function mediaType(contentType: string | null): { type: string; charset: string | null } {
  if (!contentType) return { type: '', charset: null };
  const [type, ...params] = contentType.split(';');
  const charset = params
    .map((param) => /^\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(param)?.[1] ?? null)
    .find((value) => value !== null) ?? null;
  return { type: type.trim().toLowerCase(), charset };
}

function isTextType(type: string): boolean {
  return type.startsWith('text/')
    || /^application\/(?:json|xml|javascript|ecmascript|x-javascript|x-sh|x-yaml|yaml|toml|x-www-form-urlencoded)$/.test(type)
    || /\+(?:json|xml)$/.test(type);
}

function decode(bytes: Buffer, charset: string | null): string {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

function htmlCharset(bytes: Buffer): string | null {
  const head = bytes.subarray(0, 4096).toString('latin1');
  return /<meta(?=[\t\n\f\r /])[^>]+charset[\t\n\f\r ]*=[\t\n\f\r ]*["']?([\w-]+)/i.exec(head)?.[1] ?? null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–', minus: '−',
  lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»',
  bull: '•', middot: '·', times: '×', divide: '÷', plusmn: '±', deg: '°', micro: 'µ', para: '¶',
  sect: '§', euro: '€', pound: '£', yen: '¥', cent: '¢', larr: '←', rarr: '→', uarr: '↑', darr: '↓',
  harr: '↔', le: '≤', ge: '≥', ne: '≠', asymp: '≈', infin: '∞', frac12: '½', frac14: '¼', frac34: '¾',
  szlig: 'ß', oslash: 'ø', Oslash: 'Ø', aelig: 'æ', AElig: 'Æ', eth: 'ð', ETH: 'Ð', thorn: 'þ', THORN: 'Þ',
};

const ACCENT_MARKS: Record<string, string> = {
  acute: '\u0301', grave: '\u0300', circ: '\u0302', uml: '\u0308', tilde: '\u0303', ring: '\u030a', cedil: '\u0327',
};

function namedEntity(name: string): string | undefined {
  const known = NAMED_ENTITIES[name];
  if (known !== undefined) return known;
  const accented = /^([A-Za-z])(acute|grave|circ|uml|tilde|ring|cedil)$/.exec(name);
  if (accented) return (accented[1] + ACCENT_MARKS[accented[2]]).normalize('NFC');
  return /^(?:AMP|LT|GT|QUOT)$/.test(name) ? NAMED_ENTITIES[name.toLowerCase()] : undefined;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code > 0x10ffff || (code < 0x20 && code !== 0x0a && code !== 0x09)) return '';
      return String.fromCodePoint(code);
    }
    return namedEntity(body) ?? whole;
  });
}

const HREF_ATTRIBUTE = / href *= *(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+))/i;
const ALT_ATTRIBUTE = / alt *= *(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r >]+))/i;

function attribute(tag: string, pattern: RegExp): string | null {
  const match = pattern.exec(tag);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? '') : null;
}

function hasOrdinarySegments(href: string): boolean {
  return href.split(/[?#]/, 1)[0].split(/[/\\]/).every((segment) => segment.length
    <= (/^[\0-\x7f]*$/.test(segment) ? MAX_LINK_SEGMENT_CHARS : MAX_LINK_NON_ASCII_SEGMENT_CHARS));
}

function replaceTags(html: string, pattern: RegExp, render: (tag: string, group: string) => string, closer = '>'): string {
  const last = html.lastIndexOf(closer);
  const end = last < 0 ? 0 : last + closer.length;
  return html.slice(0, end).replace(pattern, render) + html.slice(end);
}

function replaceElements(html: string, name: 'head' | 'title' | 'pre', render: (inner: string) => string): string {
  const open = new RegExp(`<${name}(?=[\\t\\n\\f\\r />])`, 'gi');
  const close = new RegExp(`</${name}[\\t\\n\\f\\r ]*>`, 'gi');
  let out = '';
  let kept = 0;
  for (let start = open.exec(html); start; start = open.exec(html)) {
    const innerStart = html.indexOf('>', open.lastIndex) + 1;
    if (innerStart === 0) break;
    close.lastIndex = innerStart;
    const end = close.exec(html);
    if (!end) break;
    out += html.slice(kept, start.index) + render(html.slice(innerStart, end.index));
    kept = close.lastIndex;
    open.lastIndex = kept;
  }
  return out + html.slice(kept);
}

const HIDDEN_ELEMENTS = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'canvas', 'math']);
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'iframe', 'noscript', 'title', 'textarea', 'xmp', 'noembed', 'noframes']);
const HIDDEN_WHEN_UNCLOSED = new Set(['script', 'style', 'template']);

function commentEnd(html: string, start: number, lastClose: number, xhtml: boolean): number {
  if (xhtml) {
    if (start + 4 > lastClose) return -1;
    const close = html.indexOf('-->', start + 4);
    return close < 0 ? -1 : close + 3;
  }
  const empty = /-?>/y;
  empty.lastIndex = start + 4;
  if (empty.test(html)) return empty.lastIndex;
  if (start + 4 > lastClose) return -1;
  const close = /--!?>/g;
  close.lastIndex = start + 4;
  return close.test(html) ? close.lastIndex : -1;
}

function scriptClose(html: string, from: number): number {
  const marker = /<!--|-->|<(\/?)script(?=[\t\n\f\r />]|$)/gi;
  marker.lastIndex = from;
  let commented = false;
  let nested = false;
  for (let match = marker.exec(html); match; match = marker.exec(html)) {
    if (match[0] === '-->') {
      commented = false;
      nested = false;
    } else if (match[0] === '<!--') {
      commented = true;
      marker.lastIndex -= 2;
    } else if (!match[1]) {
      nested = commented;
    } else if (nested) {
      nested = false;
    } else {
      return match.index;
    }
  }
  return -1;
}

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

interface TagInfo {
  end: number;
  selfClosing: boolean;
  fontAttribute: boolean;
  encoding?: string;
}

function tagEnd(html: string, from: number, lastDoubleQuote: number, lastSingleQuote: number): TagInfo {
  let i = from;
  const len = html.length;
  let fontAttribute = false;
  let encoding: string | undefined;
  while (i < len) {
    let code = html.charCodeAt(i);
    while (i < len && isAsciiSpace(code)) {
      i += 1;
      code = html.charCodeAt(i);
    }
    if (i >= len) break;
    if (code === 0x3e) return { end: i + 1, selfClosing: false, fontAttribute, encoding };
    if (code === 0x2f) {
      if (i + 1 < len && html.charCodeAt(i + 1) === 0x3e) {
        return { end: i + 2, selfClosing: true, fontAttribute, encoding };
      }
      i += 1;
      continue;
    }
    const nameStart = i;
    i += 1;
    while (i < len) {
      code = html.charCodeAt(i);
      if (isAsciiSpace(code) || code === 0x3d || code === 0x2f || code === 0x3e) break;
      i += 1;
    }
    const nameLen = i - nameStart;
    const attrName = nameLen === 4 || nameLen === 5 || nameLen === 8
      ? html.slice(nameStart, i).toLowerCase()
      : '';
    while (i < len && isAsciiSpace(html.charCodeAt(i))) i += 1;
    let valueStart = i;
    let valueEnd = i;
    if (i < len && html.charCodeAt(i) === 0x3d) {
      i += 1;
      while (i < len && isAsciiSpace(html.charCodeAt(i))) i += 1;
      valueStart = i;
      valueEnd = i;
      if (i < len) {
        code = html.charCodeAt(i);
        if ((code === 0x22 && i < lastDoubleQuote) || (code === 0x27 && i < lastSingleQuote)) {
          const quote = code === 0x22 ? '"' : "'";
          const close = html.indexOf(quote, i + 1);
          valueStart = i + 1;
          valueEnd = close;
          i = close + 1;
        } else if (code !== 0x3e) {
          valueStart = i;
          while (i < len) {
            code = html.charCodeAt(i);
            if (isAsciiSpace(code) || code === 0x3e) break;
            i += 1;
          }
          valueEnd = i;
        }
      }
    }
    if (attrName === 'color' || attrName === 'face' || attrName === 'size') fontAttribute = true;
    else if (attrName === 'encoding' && encoding === undefined) {
      encoding = html.slice(valueStart, valueEnd);
    }
  }
  return { end: len, selfClosing: false, fontAttribute, encoding };
}

function escapeAngles(value: string): string {
  return value.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

type Namespace = 'html' | 'svg' | 'math';
type DirectRule = 'math-text' | 'annotation-xml';

interface ChildNode {
  name: string;
  pInScope?: ChildNode;
  headingInScope?: ChildNode;
  liInScope?: ChildNode;
  dtInScope?: ChildNode;
  buttonInScope?: ChildNode;
  aInScope?: ChildNode;
  nobrInScope?: ChildNode;
  parent?: ChildNode;
  previous?: ChildNode;
}

interface Opening {
  name: string;
  start: number;
  ownSpace: Namespace;
  children: Namespace;
  direct?: DirectRule;
  trackChildren?: boolean;
  htmlBarrier?: Opening;
  childTop?: ChildNode;
  childLatest?: Map<string, ChildNode>;
  parent?: Opening;
  previous?: Opening;
}

const HTML_BREAKOUT = new Set([
  'b', 'big', 'blockquote', 'body', 'br', 'center', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'embed',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'hr', 'i', 'img', 'li', 'listing', 'menu', 'meta',
  'nobr', 'ol', 'p', 'pre', 'ruby', 's', 'small', 'span', 'strong', 'strike', 'sub', 'sup', 'table', 'tt', 'u', 'ul', 'var',
]);
const HTML_VOID_ELEMENTS = new Set([
  'area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'hr',
  'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const SCOPE_BARRIERS = new Set([
  'applet', 'caption', 'html', 'marquee', 'object', 'table', 'td', 'th', 'template',
]);
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const HTML_SPECIAL_BARRIERS = new Set([
  'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound', 'blockquote', 'body', 'br', 'button',
  'caption', 'center', 'col', 'colgroup', 'details', 'dir', 'dl', 'embed', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr',
  'html', 'iframe', 'img', 'input', 'keygen', 'link', 'listing', 'main', 'marquee', 'menu', 'meta', 'nav',
  'noembed', 'noframes', 'noscript', 'object', 'ol', 'param', 'plaintext', 'pre', 'script', 'search', 'section',
  'select', 'source', 'style', 'summary', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead',
  'title', 'tr', 'track', 'ul', 'wbr', 'xmp',
]);
const P_CLOSERS = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup',
  'hr', 'li', 'listing', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'search', 'section', 'summary', 'table', 'ul', 'xmp',
]);
const SVG_HTML_POINTS = new Set(['foreignobject', 'desc', 'title']);
const MATH_TEXT_POINTS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);

function decodeHtmlAttributeEncoding(value: string): string {
  return value.replace(/&(sol|plus);|&#(?:[xX]([0-9a-fA-F]+)|([0-9]+));?/g, (_whole, named: string | undefined, hex: string | undefined, dec: string | undefined) => {
    if (named === 'sol') return '/';
    if (named === 'plus') return '+';
    const digits = (hex ?? dec ?? '').replace(/^0+/, '');
    if (!digits || digits.length > 7) return '\uFFFD';
    const code = Number.parseInt(digits, hex ? 16 : 10);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD';
    return String.fromCodePoint(code);
  });
}

function isHtmlIntegrationPoint(space: Namespace, name: string, encoding: string | undefined): boolean {
  if (space === 'svg') return SVG_HTML_POINTS.has(name);
  if (space !== 'math') return false;
  if (MATH_TEXT_POINTS.has(name)) return true;
  return name === 'annotation-xml'
    && encoding !== undefined
    && /^(?:text\/html|application\/xhtml\+xml)$/i.test(decodeHtmlAttributeEncoding(encoding));
}

function popOpening(current: Opening, latest: Map<string, Opening>): Opening | undefined {
  if (current.previous) latest.set(current.name, current.previous);
  else latest.delete(current.name);
  return current.parent;
}

function pushChild(owner: Opening, name: string): void {
  const latest = owner.childLatest ?? (owner.childLatest = new Map());
  const prev = owner.childTop;
  const htmlMode = owner.children === 'html';
  const scopeBarrier = SCOPE_BARRIERS.has(name);
  const specialBarrier = HTML_SPECIAL_BARRIERS.has(name);
  const node: ChildNode = {
    name,
    pInScope: htmlMode && !scopeBarrier && name !== 'button' ? prev?.pInScope : undefined,
    headingInScope: htmlMode && !scopeBarrier ? prev?.headingInScope : undefined,
    liInScope: htmlMode && !specialBarrier && name !== 'dd' && name !== 'dt' ? prev?.liInScope : undefined,
    dtInScope: htmlMode && !specialBarrier && name !== 'li' ? prev?.dtInScope : undefined,
    buttonInScope: htmlMode && !scopeBarrier ? prev?.buttonInScope : undefined,
    aInScope: htmlMode && !scopeBarrier ? prev?.aInScope : undefined,
    nobrInScope: htmlMode && !scopeBarrier ? prev?.nobrInScope : undefined,
    parent: prev,
    previous: latest.get(name),
  };
  if (htmlMode) {
    if (name === 'p') node.pInScope = node;
    else if (HEADINGS.has(name)) node.headingInScope = node;
    else if (name === 'li') node.liInScope = node;
    else if (name === 'dd' || name === 'dt') node.dtInScope = node;
    else if (name === 'button') node.buttonInScope = node;
    else if (name === 'a') node.aInScope = node;
    else if (name === 'nobr') node.nobrInScope = node;
  }
  owner.childTop = node;
  latest.set(name, node);
}

function popChild(owner: Opening): void {
  const current = owner.childTop;
  const latest = owner.childLatest;
  if (!current || !latest) return;
  if (current.previous) latest.set(current.name, current.previous);
  else latest.delete(current.name);
  owner.childTop = current.parent;
}

function popChildThrough(owner: Opening, target: ChildNode): void {
  while (owner.childTop) {
    const current = owner.childTop;
    popChild(owner);
    if (current === target) break;
  }
}

function popChildTo(owner: Opening, name: string): void {
  const target = owner.childLatest?.get(name);
  if (target) popChildThrough(owner, target);
}

function afterDelimiter(html: string, from: number, delimiter: string): number {
  const index = html.indexOf(delimiter, from);
  return index < 0 ? html.length : index + delimiter.length;
}

function xmlDoctypeEnd(html: string, from: number): number {
  const boundary = /<!--|<\?|["'\[\]>]/g;
  boundary.lastIndex = from;
  let inSubset = false;
  for (let part = boundary.exec(html); part; part = boundary.exec(html)) {
    const token = part[0];
    if (token === '[') inSubset = true;
    else if (token === ']') inSubset = false;
    else if (token === '>') {
      if (!inSubset) return boundary.lastIndex;
    } else {
      const delimiter = token === '<!--' ? '-->' : token === '<?' ? '?>' : token;
      boundary.lastIndex = afterDelimiter(html, boundary.lastIndex, delimiter);
    }
  }
  return html.length;
}

function dropHidden(html: string, xhtml: boolean): string {
  const marker = /<!--|<!\[CDATA\[|<\?|<!|<\/(?![a-zA-Z])|<(\/?)([a-zA-Z][^\t\n\f\r />]*)/g;
  const output: string[] = [];
  const latest = new Map<string, Opening>();
  const lastCommentClose = xhtml
    ? html.lastIndexOf('-->')
    : Math.max(html.lastIndexOf('-->'), html.lastIndexOf('--!>'));
  const lastDoubleQuote = html.lastIndexOf('"');
  const lastSingleQuote = html.lastIndexOf("'");
  let top: Opening | undefined;
  let kept = 0;
  for (let match = marker.exec(html); match; match = marker.exec(html)) {
    output.push(html.slice(kept, match.index));
    if (match[0] === '<!--') {
      let end = commentEnd(html, match.index, lastCommentClose, xhtml);
      if (end < 0 && !xhtml && top?.name === 'script') {
        const close = /<\/script(?=[\t\n\f\r />])/gi;
        close.lastIndex = marker.lastIndex;
        end = close.exec(html)?.index ?? -1;
      }
      output.push(' ');
      kept = marker.lastIndex = end < 0 ? html.length : end;
      continue;
    }
    const space: Namespace = top?.children ?? 'html';
    if (match[0] === '<![CDATA[' && (xhtml || space !== 'html')) {
      const end = html.indexOf(']]>', marker.lastIndex);
      output.push(escapeAngles(html.slice(marker.lastIndex, end < 0 ? html.length : end)));
      kept = marker.lastIndex = end < 0 ? html.length : end + 3;
      continue;
    }
    if (!match[2]) {
      if (xhtml && match[0] === '<!' && html.startsWith('DOCTYPE', marker.lastIndex)) {
        kept = xmlDoctypeEnd(html, marker.lastIndex);
      } else {
        kept = afterDelimiter(html, marker.lastIndex, xhtml && match[0] === '<?' ? '?>' : '>');
      }
      marker.lastIndex = kept;
      continue;
    }

    const name = match[2].toLowerCase();
    const { end, selfClosing, fontAttribute, encoding } = tagEnd(html, marker.lastIndex, lastDoubleQuote, lastSingleQuote);
    kept = marker.lastIndex = end;
    const closing = !!match[1];
    const tag = html.slice(match.index, end);
    const breakout = closing ? name === 'p' || name === 'br' : HTML_BREAKOUT.has(name) || (name === 'font' && fontAttribute);
    let currentSpace = space;
    if (!xhtml && currentSpace !== 'html' && breakout) {
      while (top && top.children !== 'html') {
        output.length = top.start;
        top = popOpening(top, latest);
      }
      output.push(' ');
      currentSpace = top?.children ?? 'html';
    }
    const directChild = !xhtml && top !== undefined && top.childTop === undefined ? top.direct : undefined;
    const root = name === 'svg' || name === 'math';
    const mathChild = !closing && directChild === 'math-text' && (name === 'mglyph' || name === 'malignmark');
    const svgInAnnotation = !closing && directChild === 'annotation-xml' && name === 'svg';
    const foreignRoot: Namespace | undefined = mathChild
      ? 'math'
      : svgInAnnotation
        ? 'svg'
        : root && currentSpace === 'html'
          ? name
          : undefined;
    const empty = selfClosing && (xhtml || currentSpace !== 'html' || foreignRoot !== undefined);
    if (!closing && !xhtml && currentSpace === 'html' && name === 'plaintext') {
      output.push(escapeAngles(html.slice(end).replace(/&/g, '&amp;')));
      kept = html.length;
      break;
    }
    if (!closing && !xhtml && currentSpace === 'html' && top?.childTop) {
      if (name === 'li' && top.childTop.liInScope) popChildThrough(top, top.childTop.liInScope);
      else if ((name === 'dd' || name === 'dt') && top.childTop.dtInScope) popChildThrough(top, top.childTop.dtInScope);
      else if (name === 'button' && top.childTop.buttonInScope) popChildThrough(top, top.childTop.buttonInScope);
      else if (name === 'a' && top.childTop.aInScope) popChildThrough(top, top.childTop.aInScope);
      else if (name === 'nobr' && top.childTop.nobrInScope) popChildThrough(top, top.childTop.nobrInScope);
      else if ((name === 'option' || name === 'optgroup') && top.childTop.name === 'option') popChild(top);
      if (top.childTop?.pInScope && P_CLOSERS.has(name)) popChildThrough(top, top.childTop.pInScope);
      if (top.childTop && HEADINGS.has(name) && HEADINGS.has(top.childTop.name)) popChild(top);
    }
    if (!closing && !xhtml && currentSpace === 'html' && RAW_TEXT_ELEMENTS.has(name)) {
      const closer = new RegExp(`</${name}(?=[\\t\\n\\f\\r />]|$)`, 'gi');
      closer.lastIndex = end;
      const close = name === 'script' ? scriptClose(html, end) : closer.exec(html)?.index ?? -1;
      kept = marker.lastIndex = close < 0 ? html.length : tagEnd(html, close + name.length + 2, lastDoubleQuote, lastSingleQuote).end;
      const inner = html.slice(end, close < 0 ? html.length : close);
      if (name === 'title') output.push('<title>', inner, close < 0 ? '' : '</title>');
      else if (!HIDDEN_ELEMENTS.has(name)) output.push(escapeAngles(inner));
      else output.push(' ');
      continue;
    }
    if (closing) {
      if (currentSpace === 'html' && top?.trackChildren && name === 'p') {
        if (top.childTop?.pInScope) popChildThrough(top, top.childTop.pInScope);
      } else if (currentSpace === 'html' && top?.trackChildren && HEADINGS.has(name)) {
        if (top.childTop?.headingInScope) popChildThrough(top, top.childTop.headingInScope);
      } else if (top?.childLatest?.has(name)) {
        popChildTo(top, name);
      } else {
        const opening = latest.get(name);
        const foreignEndBlocked = !xhtml
          && opening !== undefined
          && !HIDDEN_ELEMENTS.has(name)
          && opening.ownSpace !== 'html'
          && (top?.ownSpace === 'html' || top?.childTop !== undefined || opening.htmlBarrier !== top?.htmlBarrier);
        if (opening && !foreignEndBlocked) {
          let truncated = false;
          while (top) {
            const current: Opening = top;
            top = popOpening(current, latest);
            if (HIDDEN_ELEMENTS.has(current.name)) {
              output.length = current.start;
              truncated = true;
            }
            if (current === opening) break;
          }
          if (truncated) output.push(' ');
          continue;
        }
        if (HIDDEN_ELEMENTS.has(name)) continue;
      }
    } else {
      const foreignElement = !xhtml && currentSpace !== 'html';
      const integration = !xhtml && isHtmlIntegrationPoint(currentSpace, name, encoding);
      const mathAnnotation = !xhtml && currentSpace === 'math' && name === 'annotation-xml' && !integration;
      if (HIDDEN_ELEMENTS.has(name) || integration || mathAnnotation || foreignRoot || foreignElement) {
        if (!empty) {
          const ownSpace: Namespace = foreignRoot ?? currentSpace;
          const children: Namespace = integration ? 'html' : ownSpace;
          const direct: DirectRule | undefined = !xhtml && currentSpace === 'math'
            ? MATH_TEXT_POINTS.has(name)
              ? 'math-text'
              : mathAnnotation
                ? 'annotation-xml'
                : undefined
            : undefined;
          const trackChildren = !xhtml && (integration || (children === 'html' && Boolean(top?.trackChildren)));
          const htmlBarrier = ownSpace === 'html' ? undefined : top?.ownSpace === 'html' ? top : top?.htmlBarrier;
          const opening: Opening = {
            name,
            ownSpace,
            children,
            direct,
            trackChildren,
            htmlBarrier,
            start: output.length,
            parent: top,
            previous: latest.get(name),
          };
          if (ownSpace === 'html') opening.htmlBarrier = opening;
          top = opening;
          latest.set(name, top);
        }
        continue;
      }
      if (top?.trackChildren && !empty) {
        if (currentSpace !== 'html' || !HTML_VOID_ELEMENTS.has(name)) pushChild(top, name);
      }
    }
    output.push(tag.endsWith('>') && /[<>]/.test(tag.slice(1, -1)) ? `<${escapeAngles(tag.slice(1, -1))}>` : tag);
  }
  output.push(html.slice(kept));
  for (let opening: Opening | undefined = top; opening; opening = opening.parent) {
    if (HIDDEN_WHEN_UNCLOSED.has(opening.name)) output.length = opening.start;
  }
  return output.join('');
}

function stripTags(html: string): string {
  let stripped = html;
  let previous: string;
  do {
    previous = stripped;
    stripped = replaceTags(stripped, /<[^>]*>/g, () => '');
  } while (stripped !== previous);
  return decodeEntities(stripped);
}

const LINK_OPEN = '\u0001';
const LINK_HREF_END = '\u0002';
const LINK_CLOSE = '\u0003';
const PRE_MARK = '\u0004';

const BLOCK_TAGS = 'p|div|section|article|header|footer|nav|main|aside|table|thead|tbody|tfoot|tr|ul|ol|dl|dt|dd|blockquote|figure|figcaption|form|fieldset|details|summary|address|center';

export function htmlToText(html: string, baseUrl?: URL, xhtml = false): { title: string | null; text: string } {
  let source = dropHidden(html.replace(/[\u0001-\u0004]/g, ''), xhtml);
  let title: string | null = null;
  let titled = false;
  replaceElements(source, 'title', (inner) => {
    if (!titled) title = stripTags(replaceTags(inner, /<!--[\s\S]*?-->/g, () => ' ', '-->')).replace(/\s+/g, ' ').trim() || null;
    titled = true;
    return '';
  });
  source = replaceElements(replaceElements(source, 'head', () => ' '), 'title', () => ' ');

  const blocks: string[] = [];
  source = replaceElements(source, 'pre', (inner) => {
    blocks.push(stripTags(inner.replace(/<br[\t\n\f\r ]*\/?>/gi, '\n')).replace(/^\n+/, '').trimEnd());
    return `<div>${PRE_MARK}${blocks.length - 1}${PRE_MARK}</div>`;
  });

  let linkChars = 0;
  source = replaceTags(source.replace(/[\t\n\f\r ]+/g, ' '), /<a(?=[ />])[^>]*>/gi, (tag) => {
    const href = attribute(tag, HREF_ATTRIBUTE);
    if (!href || /^\s*(?:javascript|data|vbscript):/i.test(href) || href.startsWith('#')) return LINK_OPEN + LINK_HREF_END;
    let resolved = href.trim();
    if (linkChars < MAX_LINK_EXPANSION_CHARS && hasOrdinarySegments(resolved)) {
      const written = resolved.length;
      resolved = URL.parse(resolved, baseUrl)?.href ?? resolved;
      linkChars += (baseUrl?.href.length ?? 0) + Math.max(written, resolved.length);
    }
    return `${LINK_OPEN}${resolved}${LINK_HREF_END}`;
  }).replace(/<\/a *>/gi, LINK_CLOSE);
  source = replaceTags(source, /<h([1-6])(?=[ />])[^>]*>/gi, (_tag, level) => `\n\n${'#'.repeat(Number(level))} `)
    .replace(/<\/h[1-6] *>/gi, '\n\n');
  source = replaceTags(source, /<li(?=[ />])[^>]*>/gi, () => '\n- ')
    .replace(/<br *\/?>/gi, '\n');
  source = replaceTags(source, /<hr(?=[ />])[^>]*>/gi, () => '\n\n---\n\n')
    .replace(/<\/(?:td|th) *>/gi, ' | ');
  source = replaceTags(source, new RegExp(`</?(?:${BLOCK_TAGS})(?=[ />-])[^>]*>`, 'gi'), () => '\n');
  source = replaceTags(source, /<img(?=[ />])[^>]*>/gi, (tag) => {
    const alt = attribute(tag, ALT_ATTRIBUTE)?.trim();
    return alt ? ` [image: ${alt}] ` : ' ';
  });
  let text = stripTags(source.replace(/[^\S\n]+/g, ' '))
    .replace(new RegExp(`${LINK_OPEN}([^${LINK_OPEN}${LINK_HREF_END}]*)${LINK_HREF_END}([^${LINK_OPEN}${LINK_CLOSE}]*)${LINK_CLOSE}`, 'g'),
      (_whole, href: string, label: string) => {
        const shown = label.trim();
        if (!href) return label;
        return shown ? `[${shown}](${href})` : href;
      })
    .replace(new RegExp(`${LINK_OPEN}[^${LINK_OPEN}${LINK_HREF_END}]*${LINK_HREF_END}`, 'g'), '')
    .replace(/[\u0001-\u0003]/g, '');
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(new RegExp(`${PRE_MARK}(\\d+)${PRE_MARK}`, 'g'), (_whole, index: string) => `\`\`\`\n${blocks[Number(index)] ?? ''}\n\`\`\``);
  return { title, text };
}

function pageOf(text: string, startIndex: number): { body: string; note: string } {
  const total = text.length;
  if (startIndex >= total && total > 0) {
    return { body: '', note: `start_index ${startIndex} is past the end of the page (${total} characters).` };
  }
  const end = Math.min(total, startIndex + WEB_FETCH_PAGE_CHARS);
  const body = text.slice(startIndex, end);
  if (startIndex === 0 && end === total) return { body, note: '' };
  const more = end < total ? ` Call WebFetch again with start_index=${end} to read more.` : '';
  return { body, note: `Characters ${startIndex}–${end} of ${total}.${more}` };
}

export async function fetchWebPage(fetchImpl: GuardedFetch, request: WebFetchRequest): Promise<ToolResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  timer.unref?.();
  const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
  const allowHttp = request.allowPrivateNetwork;
  const original = request.url;
  let current = upgraded(original, allowHttp);
  const visited = new Set<string>();
  try {
    for (let hop = 0; ; hop += 1) {
      visited.add(current.href);
      const { response, release } = await fetchImpl(
        current.href,
        {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          signal,
          headers: {
            accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5',
            'user-agent': 'Mozilla/5.0 (compatible; Cindy WebFetch)',
          },
        },
        () => signal.throwIfAborted(),
        { targetUrl: current.href, allowHttp, allowPrivateNetwork: request.allowPrivateNetwork },
      );
      try {
        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get('location');
          if (!location) return textResult(`${current.href} returned HTTP ${response.status} without a redirect address.`, true);
          let next: URL;
          try {
            next = new URL(location, current);
          } catch {
            return textResult(`${current.href} redirected to an invalid address: ${location}`, true);
          }
          if (next.protocol !== 'http:' && next.protocol !== 'https:') {
            return textResult(`${current.href} redirected to an unsupported address: ${next.href}`, true);
          }
          if (!sameSite(current, next) || next.username || next.password) {
            return textResult([
              `The URL redirected to a different host: ${next.href}`,
              'It was not followed. Call WebFetch again with this URL if you want its content.',
            ].join('\n'));
          }
          next = upgraded(next, allowHttp);
          if (visited.has(next.href)) return textResult(`${original.href} redirects in a loop.`, true);
          if (hop + 1 > MAX_REDIRECTS) return textResult(`${original.href} redirected more than ${MAX_REDIRECTS} times.`, true);
          current = next;
          continue;
        }
        if (!response.ok) {
          return textResult(`${current.href} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`, true);
        }
        const { type, charset } = mediaType(response.headers.get('content-type'));
        const isHtml = type === 'text/html' || type === 'application/xhtml+xml';
        if (type && !isHtml && !isTextType(type)) {
          return textResult(`${current.href} is ${type}, not a text page. WebFetch returns text only; download it with a command if you need the file.`, true);
        }
        const { bytes, cut } = await readBody(response);
        const sniffedHtml = !type && /^\s*(?:<!doctype html|<html|<head|<body)(?=[\t\n\f\r />]|$)/i.test(bytes.subarray(0, 512).toString('latin1'));
        let title: string | null = null;
        let text: string;
        if (isHtml || sniffedHtml) {
          const converted = htmlToText(decode(bytes, charset ?? htmlCharset(bytes)), current, type === 'application/xhtml+xml');
          title = converted.title;
          text = converted.text;
        } else {
          text = decode(bytes, charset);
        }
        const page = pageOf(text, request.startIndex);
        const header = [
          `URL: ${current.href}`,
          ...(title ? [`Title: ${title}`] : []),
          ...(cut ? [`Only the first ${MAX_BODY_BYTES / (1024 * 1024)} MB of the response was read.`] : []),
          ...(page.note ? [page.note] : []),
        ];
        return textResult(`${header.join('\n')}\n\n${page.body || '(The page has no text.)'}`);
      } finally {
        try {
          await response.body?.cancel().catch(() => undefined);
        } finally {
          await release();
        }
      }
    }
  } catch (error) {
    if (error instanceof SsrFBlockedError) {
      return textResult([
        `${current.href} is on the local or a private network.`,
        "Fetching it needs the user's confirmation on the computer where the task runs.",
      ].join(' '), true);
    }
    if (controller.signal.aborted && !request.signal?.aborted) {
      return textResult(`Fetching ${current.href} timed out after ${TIMEOUT_MS / 1000} seconds.`, true);
    }
    if (request.signal?.aborted) return textResult('The fetch was cancelled.', true);
    return textResult(`Could not fetch ${current.href}: ${(error as Error)?.message ?? String(error)}`, true);
  } finally {
    clearTimeout(timer);
  }
}
