export interface ParsedDataUrl {
  mimeType: string;
  base64: boolean;
  payload: string;
}

export interface ParsedBase64DataUrl {
  header: RegExpExecArray;
  payload: string;
}

export interface ParseBase64DataUrlOptions {
  allowEmpty?: boolean;
  allowLineTerminators?: boolean;
  maxHeaderLength?: number;
}

export interface InlineBase64DataUrlOptions {
  caseInsensitive?: boolean;
  headerPattern: RegExp;
  maxHeaderLength?: number;
  payloadMode: 'strict-padding' | 'loose' | 'loose-whitespace';
}

function isBase64DataChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a)
    || (code >= 0x61 && code <= 0x7a)
    || (code >= 0x30 && code <= 0x39)
    || code === 0x2b
    || code === 0x2f
  );
}

function isJsWhitespace(code: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  if (code < 0xa0) return false;
  return (
    code === 0xa0
    || code === 0x1680
    || (code >= 0x2000 && code <= 0x200a)
    || code === 0x2028
    || code === 0x2029
    || code === 0x202f
    || code === 0x205f
    || code === 0x3000
    || code === 0xfeff
  );
}

function hasLineTerminator(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

export function parseDataUrl(value: string): ParsedDataUrl | null {
  if (value.length < 6 || value.slice(0, 5).toLowerCase() !== 'data:') return null;
  const comma = value.indexOf(',');
  if (comma < 5) return null;
  const header = value.slice(5, comma);
  const segments = header.split(';');
  const mimeType = segments[0].trim().toLowerCase();
  if (!mimeType) return null;
  const base64 = segments.slice(1).some((segment) => segment.trim().toLowerCase() === 'base64');
  return { mimeType, base64, payload: value.slice(comma + 1) };
}

export function parseBase64DataUrl(
  value: string,
  headerPattern: RegExp,
  options?: ParseBase64DataUrlOptions,
): ParsedBase64DataUrl | null {
  const comma = value.indexOf(',');
  const maxHeaderLength = options?.maxHeaderLength ?? 2048;
  if (comma < 5 || comma > maxHeaderLength) return null;
  const header = headerPattern.exec(value.slice(0, comma));
  if (!header) return null;
  const payload = value.slice(comma + 1);
  if (!options?.allowEmpty && payload.length === 0) return null;
  if (!options?.allowLineTerminators && hasLineTerminator(payload)) return null;
  return { header, payload };
}

export function isCanonicalBase64(value: string): boolean {
  const len = value.length;
  if (len === 0) return true;
  if (len % 4 !== 0) return false;
  const pad = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const end = len - pad;
  for (let index = 0; index < end; index += 1) {
    if (!isBase64DataChar(value.charCodeAt(index))) return false;
  }
  return true;
}

export function isStrictBase64Chars(
  value: string,
  options?: { allowEmpty?: boolean },
): boolean {
  const pad = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  const end = value.length - pad;
  if (!options?.allowEmpty && end === 0) return false;
  for (let index = 0; index < end; index += 1) {
    if (!isBase64DataChar(value.charCodeAt(index))) return false;
  }
  return true;
}

export function isLooseBase64Chars(
  value: string,
  options?: { allowEmpty?: boolean; allowWhitespace?: boolean; allowLineBreaks?: boolean },
): boolean {
  if (!options?.allowEmpty && value.length === 0) return false;
  const allowWhitespace = options?.allowWhitespace === true;
  const allowLineBreaks = options?.allowLineBreaks === true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (isBase64DataChar(code) || code === 0x3d) continue;
    if (allowWhitespace && isJsWhitespace(code)) continue;
    if (allowLineBreaks && (code === 0x0d || code === 0x0a)) continue;
    return false;
  }
  return true;
}

export function normalizeBase64Payload(payload: string): string | null {
  let hasLineBreak = false;
  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index);
    if (isBase64DataChar(code) || code === 0x3d) continue;
    if (code === 0x0d || code === 0x0a) {
      hasLineBreak = true;
      continue;
    }
    return null;
  }
  if (!hasLineBreak) return payload;
  let cleaned = '';
  let start = 0;
  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index);
    if (code === 0x0d || code === 0x0a) {
      if (index > start) cleaned += payload.slice(start, index);
      start = index + 1;
    }
  }
  if (start < payload.length) cleaned += payload.slice(start);
  return cleaned;
}

export function base64DecodedByteLength(payload: string): number {
  let chars = 0;
  let padding = 0;
  for (let index = 0; index < payload.length; index += 1) {
    const code = payload.charCodeAt(index);
    if (isJsWhitespace(code)) continue;
    chars += 1;
    if (code === 0x3d) padding += 1;
    else padding = 0;
  }
  return Math.max(0, Math.floor((chars * 3) / 4) - Math.min(padding, 2));
}

function findDataPrefix(text: string, from: number, caseInsensitive: boolean): number {
  if (!caseInsensitive) return text.indexOf('data:', from);
  const limit = text.length - 5;
  for (let index = from; index <= limit; index += 1) {
    const c0 = text.charCodeAt(index);
    if (c0 !== 0x64 && c0 !== 0x44) continue;
    const c1 = text.charCodeAt(index + 1);
    if (c1 !== 0x61 && c1 !== 0x41) continue;
    const c2 = text.charCodeAt(index + 2);
    if (c2 !== 0x74 && c2 !== 0x54) continue;
    const c3 = text.charCodeAt(index + 3);
    if (c3 !== 0x61 && c3 !== 0x41) continue;
    if (text.charCodeAt(index + 4) === 0x3a) return index;
  }
  return -1;
}

function scanInlineBase64PayloadEnd(
  text: string,
  payloadStart: number,
  mode: InlineBase64DataUrlOptions['payloadMode'],
): number {
  let index = payloadStart;
  const len = text.length;
  if (mode === 'strict-padding') {
    while (index < len && isBase64DataChar(text.charCodeAt(index))) index += 1;
    if (index === payloadStart) return payloadStart;
    if (index < len && text.charCodeAt(index) === 0x3d) index += 1;
    if (index < len && text.charCodeAt(index) === 0x3d) index += 1;
    return index;
  }
  const allowWhitespace = mode === 'loose-whitespace';
  while (index < len) {
    const code = text.charCodeAt(index);
    if (isBase64DataChar(code) || code === 0x3d || (allowWhitespace && isJsWhitespace(code))) {
      index += 1;
      continue;
    }
    break;
  }
  return index;
}

export function forEachInlineBase64DataUrl(
  text: string,
  options: InlineBase64DataUrlOptions,
  visitor: (start: number, end: number) => void,
): void {
  const caseInsensitive = options.caseInsensitive === true;
  const maxHeaderLength = options.maxHeaderLength ?? 256;
  let cursor = 0;
  while (cursor < text.length) {
    const start = findDataPrefix(text, cursor, caseInsensitive);
    if (start < 0) break;
    const headerStart = start + 5;
    const maxComma = Math.min(text.length, headerStart + maxHeaderLength + 8);
    let comma = -1;
    for (let index = headerStart; index < maxComma; index += 1) {
      if (text.charCodeAt(index) === 0x2c) {
        comma = index;
        break;
      }
    }
    if (comma < headerStart + 7) {
      cursor = headerStart;
      continue;
    }
    const base64Tag = text.slice(comma - 7, comma);
    const hasBase64Tag = caseInsensitive
      ? base64Tag.toLowerCase() === ';base64'
      : base64Tag === ';base64';
    if (!hasBase64Tag) {
      cursor = headerStart;
      continue;
    }
    const headerSegment = text.slice(headerStart, comma - 7);
    if (headerSegment.length > maxHeaderLength || !options.headerPattern.test(headerSegment)) {
      cursor = headerStart;
      continue;
    }
    const payloadStart = comma + 1;
    const end = scanInlineBase64PayloadEnd(text, payloadStart, options.payloadMode);
    if (end <= payloadStart) {
      cursor = headerStart;
      continue;
    }
    visitor(start, end);
    cursor = end;
  }
}

export function replaceInlineBase64DataUrls(
  text: string,
  options: InlineBase64DataUrlOptions,
  replace: (start: number, end: number) => string | null,
): string {
  let result = '';
  let lastCopied = 0;
  let changed = false;
  forEachInlineBase64DataUrl(text, options, (start, end) => {
    const replacement = replace(start, end);
    if (replacement === null) return;
    changed = true;
    if (start > lastCopied) result += text.slice(lastCopied, start);
    result += replacement;
    lastCopied = end;
  });
  if (!changed) return text;
  if (lastCopied < text.length) result += text.slice(lastCopied);
  return result;
}
