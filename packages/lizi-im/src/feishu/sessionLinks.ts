const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEVICE_ID_RE = /^[A-Za-z0-9._:@-]{1,256}$/;
const MESSAGE_ID_RE = /^[^\x00-\x20\x7f]{1,256}$/;
const DEEP_LINK_PREFIX_RE = /^(?:cindy|xdt-maker):\/\//i;
const QUICK_CHECK_RE = /(?:cindy|xdt-maker):\/\//i;
const LINK_LABEL_SCAN_LIMIT = 1024;
const LINK_TARGET_SCAN_LIMIT = 2048;

function encodeUriParam(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function normalizeShareOrigin(shareBaseUrl: string | null | undefined): string | null {
  if (!shareBaseUrl) return null;
  let parsed: URL;
  try {
    parsed = new URL(shareBaseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

export function rewriteCindySessionUrl(
  rawUrl: string,
  shareBaseUrl: string | null | undefined,
): string | null {
  const base = normalizeShareOrigin(shareBaseUrl);
  if (!base) return null;
  const trimmed = rawUrl.trim();
  const prefix = DEEP_LINK_PREFIX_RE.exec(trimmed);
  if (!prefix) return null;
  const rest = trimmed.slice(prefix[0].length);
  if (!rest || rest.includes('#')) return null;

  const queryIndex = rest.indexOf('?');
  const pathPart = queryIndex === -1 ? rest : rest.slice(0, queryIndex);
  const queryPart = queryIndex === -1 ? '' : rest.slice(queryIndex + 1);
  const segments = pathPart.split('/');
  if (segments.length !== 2 || segments[0] !== 'session' || !segments[1]) return null;

  let sessionId: string;
  try {
    sessionId = decodeURIComponent(segments[1]);
  } catch {
    return null;
  }
  if (!SESSION_ID_RE.test(sessionId)) return null;

  let device: string | undefined;
  let message: string | undefined;
  if (queryPart) {
    for (const pair of queryPart.split('&')) {
      if (!pair) return null;
      const eq = pair.indexOf('=');
      if (eq <= 0) return null;
      const key = pair.slice(0, eq);
      let value: string;
      try {
        value = decodeURIComponent(pair.slice(eq + 1));
      } catch {
        return null;
      }
      if (key === 'device') {
        if (device !== undefined || !DEVICE_ID_RE.test(value)) return null;
        device = value;
      } else if (key === 'message') {
        if (message !== undefined || !MESSAGE_ID_RE.test(value)) return null;
        message = value;
      } else {
        return null;
      }
    }
  }

  try {
    const params: string[] = [];
    if (device !== undefined) params.push(`device=${encodeUriParam(device)}`);
    if (message !== undefined) params.push(`message=${encodeUriParam(message)}`);
    const query = params.length > 0 ? `?${params.join('&')}` : '';
    return `${base}/open#session/${encodeUriParam(sessionId)}${query}`;
  } catch {
    return null;
  }
}

function parseMarkdownLinkAt(
  text: string,
  start: number,
): { link: { targetStart: number; targetEnd: number; closeParen: number } | null; scanned: number } {
  let depth = 1;
  let p = start + 1;
  const labelLimit = Math.min(text.length, p + LINK_LABEL_SCAN_LIMIT);
  for (; p < labelLimit; p += 1) {
    const ch = text.charCodeAt(p);
    if (ch === 0x0a) return { link: null, scanned: p - start };
    if (ch === 0x5c) {
      p += 1;
      continue;
    }
    if (ch === 0x5b) depth += 1;
    else if (ch === 0x5d && (depth -= 1) === 0) break;
  }
  if (p >= labelLimit || text.charCodeAt(p + 1) !== 0x28) {
    return { link: null, scanned: p - start };
  }
  const targetStart = p + 2;
  const targetLimit = Math.min(text.length, targetStart + LINK_TARGET_SCAN_LIMIT);
  let parens = 1;
  let angle = false;
  let q = targetStart;
  for (; q < targetLimit; q += 1) {
    const ch = text.charCodeAt(q);
    if (ch === 0x0a) return { link: null, scanned: q - start };
    if (ch === 0x5c) {
      q += 1;
      continue;
    }
    if (angle) {
      if (ch === 0x3e) angle = false;
      continue;
    }
    if (ch === 0x3c && text.slice(targetStart, q).trim() === '') {
      angle = true;
      continue;
    }
    if (ch === 0x28) parens += 1;
    else if (ch === 0x29 && (parens -= 1) === 0) {
      return { link: { targetStart, targetEnd: q, closeParen: q }, scanned: q - start };
    }
  }
  return { link: null, scanned: q - start };
}

function findClosingBackticks(text: string, start: number, count: number): number {
  let i = start;
  while (i < text.length) {
    const pos = text.indexOf('`', i);
    if (pos === -1) return -1;
    let end = pos + 1;
    while (end < text.length && text.charCodeAt(end) === 0x60) end += 1;
    if (end - pos === count) return end;
    i = end;
  }
  return -1;
}

function rewriteLinkTarget(inner: string, base: string): string | null {
  const trimmed = inner.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>');
    if (close <= 1) return null;
    const rewritten = rewriteCindySessionUrl(trimmed.slice(1, close), base);
    if (!rewritten) return null;
    return `<${rewritten}>${trimmed.slice(close + 1)}`;
  }
  const titleMatch = /\s+("[^"]*"|'[^']*')$/.exec(trimmed);
  const rawUrl = titleMatch ? trimmed.slice(0, titleMatch.index) : trimmed;
  const suffix = titleMatch ? titleMatch[0] : '';
  const rewritten = rewriteCindySessionUrl(rawUrl, base);
  if (!rewritten) return null;
  return `${rewritten}${suffix}`;
}

function rewriteAnchorLinks(segment: string, base: string): string {
  if (!QUICK_CHECK_RE.test(segment)) return segment;
  return segment.replace(
    /(<a\b[^<>]*?\shref=)(["'])((?:cindy|xdt-maker):\/\/[^"'\s<>]+)\2/gi,
    (full, prefix: string, quote: string, url: string) => {
      const hasAmpEntity = /&amp;/i.test(url);
      const decodedUrl = hasAmpEntity ? url.replace(/&amp;/gi, '&') : url;
      const rewritten = rewriteCindySessionUrl(decodedUrl, base);
      if (!rewritten) return full;
      const encoded = hasAmpEntity ? rewritten.replace(/&/g, '&amp;') : rewritten;
      return `${prefix}${quote}${encoded}${quote}`;
    },
  );
}

function rewriteSegment(segment: string, base: string): string {
  if (!QUICK_CHECK_RE.test(segment)) return segment;
  let out = '';
  let plain = '';
  let i = 0;
  let budget = Math.max(segment.length * 4, 8192);
  const flushPlain = () => {
    if (!plain) return;
    out += rewriteAnchorLinks(plain, base);
    plain = '';
  };
  while (i < segment.length) {
    const ch = segment.charCodeAt(i);
    if (ch === 0x5c && i + 1 < segment.length) {
      plain += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === 0x60) {
      let openEnd = i + 1;
      while (openEnd < segment.length && segment.charCodeAt(openEnd) === 0x60) openEnd += 1;
      const closeEnd = findClosingBackticks(segment, openEnd, openEnd - i);
      if (closeEnd !== -1) {
        flushPlain();
        out += segment.slice(i, closeEnd);
        i = closeEnd;
        continue;
      }
      plain += segment.slice(i, openEnd);
      i = openEnd;
      continue;
    }
    if (ch === 0x5b && budget > 0 && (i === 0 || segment.charCodeAt(i - 1) !== 0x21)) {
      const { link, scanned } = parseMarkdownLinkAt(segment, i);
      budget -= Math.max(1, scanned);
      if (link) {
        const inner = segment.slice(link.targetStart, link.targetEnd);
        const rewritten = rewriteLinkTarget(inner, base);
        if (rewritten !== null) {
          flushPlain();
          out += `${segment.slice(i, link.targetStart)}${rewritten})`;
          i = link.closeParen + 1;
          continue;
        }
      }
    }
    plain += segment[i];
    i += 1;
  }
  flushPlain();
  return out;
}

function matchOpeningFence(line: string): { char: string; length: number } | null {
  const trimmed = line.trimStart();
  const ch = trimmed[0];
  if (ch !== '`' && ch !== '~') return null;
  let length = 0;
  while (length < trimmed.length && trimmed[length] === ch) length += 1;
  if (length < 3) return null;
  const rest = trimmed.slice(length);
  if (ch === '`' && rest.includes('`')) return null;
  return { char: ch, length };
}

function isClosingFence(line: string, fence: { char: string; length: number }): boolean {
  const trimmed = line.trimStart();
  if (trimmed[0] !== fence.char) return false;
  let length = 0;
  while (length < trimmed.length && trimmed[length] === fence.char) length += 1;
  if (length < fence.length) return false;
  return trimmed.slice(length).trim() === '';
}

export function rewriteFeishuSessionLinks(
  text: string,
  shareBaseUrl?: string | null,
): string {
  if (!text || !QUICK_CHECK_RE.test(text)) return text;
  const base = normalizeShareOrigin(shareBaseUrl);
  if (!base) return text;
  const lines = text.split('\n');
  const out: string[] = [];
  let plainLines: string[] = [];
  let fence: { char: string; length: number } | null = null;
  const flushPlain = () => {
    if (plainLines.length === 0) return;
    out.push(rewriteSegment(plainLines.join('\n'), base));
    plainLines = [];
  };
  for (const line of lines) {
    if (fence) {
      out.push(line);
      if (isClosingFence(line, fence)) fence = null;
      continue;
    }
    const open = matchOpeningFence(line);
    if (open) {
      flushPlain();
      out.push(line);
      fence = open;
      continue;
    }
    plainLines.push(line);
  }
  flushPlain();
  return out.join('\n');
}
