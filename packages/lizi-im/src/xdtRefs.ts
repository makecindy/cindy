import path from 'node:path';

import { tt } from './transportText.js';

export interface XdtImageRef {
  alt: string;
  url: string;
  start: number;
  end: number;
}

interface ParsedXdtRef extends XdtImageRef {
  kind: 'image' | 'file';
}

function refStartsAt(text: string, openBracket: number): boolean {
  const image = openBracket > 0 && text[openBracket - 1] === '!';
  let altEnd = openBracket + 1;
  while (
    altEnd < text.length &&
    text[altEnd] !== '[' &&
    !(text[altEnd] === ']' && text[altEnd + 1] === '(')
  ) {
    altEnd += 1;
  }
  if (altEnd >= text.length || text[altEnd] === '[') return false;

  const urlStart = altEnd + 2;
  const schemeStart = text.charCodeAt(urlStart) === 0x3c ? urlStart + 1 : urlStart;
  return image
    ? text.startsWith('xdt-image://', schemeStart) || text.startsWith('cindy-media://', schemeStart)
    : text.startsWith('xdt-file://', schemeStart);
}

function parseXdtRefs(text: string): ParsedXdtRef[] {
  const refs: ParsedXdtRef[] = [];
  let cursor = 0;
  const cachedEnds = { ')': -2, '>': -2 };
  const nextEnd = (delimiter: keyof typeof cachedEnds, from: number): number => {
    const cached = cachedEnds[delimiter];
    if (cached === -1 || cached >= from) return cached;
    const end = text.indexOf(delimiter, from);
    cachedEnds[delimiter] = end;
    return end;
  };

  while (cursor < text.length) {
    const openBracket = text.indexOf('[', cursor);
    if (openBracket === -1) break;

    const image = openBracket > 0 && text[openBracket - 1] === '!';
    const start = image ? openBracket - 1 : openBracket;
    const altStart = openBracket + 1;
    let altEnd = altStart;
    while (
      altEnd < text.length &&
      text[altEnd] !== '[' &&
      !(text[altEnd] === ']' && text[altEnd + 1] === '(')
    ) {
      altEnd += 1;
    }

    if (text[altEnd] === '[') {
      cursor = altEnd;
      continue;
    }
    if (altEnd >= text.length) break;

    const urlStart = altEnd + 2;
    const angled = text.charCodeAt(urlStart) === 0x3c ;
    const schemeStart = angled ? urlStart + 1 : urlStart;
    const scheme = image
      ? text.startsWith('xdt-image://', schemeStart)
        ? 'xdt-image://'
        : text.startsWith('cindy-media://', schemeStart)
          ? 'cindy-media://'
          : null
      : text.startsWith('xdt-file://', schemeStart)
        ? 'xdt-file://'
        : null;
    if (!scheme) {
      cursor = urlStart;
      continue;
    }

    const contentStart = schemeStart + scheme.length;
    const urlEnd = nextEnd(angled ? '>' : ')', contentStart);
    if (urlEnd === -1) {
      if (!angled) break;
      cursor = urlStart;
      continue;
    }
    let recovery = -1;
    for (
      let bracket = text.indexOf('[', contentStart);
      bracket !== -1 && bracket < urlEnd;
      bracket = text.indexOf('[', bracket + 1)
    ) {
      if (refStartsAt(text, bracket)) {
        recovery = bracket;
        break;
      }
    }
    if (recovery !== -1) {
      cursor = recovery;
      continue;
    }
    const url = text.slice(schemeStart, urlEnd);
    if (angled && (text[urlEnd + 1] !== ')' || /[<\r\n]/.test(url))) {
      cursor = urlStart;
      continue;
    }
    const end = urlEnd + (angled ? 2 : 1);
    if (urlEnd > contentStart) {
      refs.push({
        kind: image ? 'image' : 'file',
        alt: text.slice(altStart, altEnd),
        url,
        start,
        end,
      });
    }
    cursor = end;
  }

  return refs;
}

function replaceXdtRefs(
  text: string,
  refs: ReadonlyArray<ParsedXdtRef>,
  replacement: (ref: ParsedXdtRef) => string,
): string {
  if (refs.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const ref of refs) {
    parts.push(text.slice(cursor, ref.start), replacement(ref));
    cursor = ref.end;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

export function normalizeXdtAbsPath(decoded: string): string {
  return decoded.replace(/^\/+([A-Za-z]:[\\/])/, '$1');
}

export function xdtFileUrlToAbsPath(url: string): string {
  const raw = url.replace(/^xdt-file:\/\//, '');
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  return normalizeXdtAbsPath(decoded);
}

export function stripXdtForStreaming(text: string): string {
  const refs = parseXdtRefs(text);
  return replaceXdtRefs(text, refs, (ref) => {
    if (ref.kind === 'image') {
      const name = ref.alt || tt('imBot.text.transport.streaming.imageFallbackName', '图片');
      return tt('imBot.text.transport.streaming.imageUploading', '[🖼️ {{name}} · 上传中...]', { name });
    }
    const name = ref.alt || path.basename(xdtFileUrlToAbsPath(ref.url));
    return tt('imBot.text.transport.streaming.filePreparing', '[📎 {{name}} · 准备发送...]', { name });
  });
}

export function classifyXdtOnly(
  text: string,
): 'image-only' | 'file-only' | 'mixed-or-text' {
  const refs = parseXdtRefs(text);
  const trimmed = replaceXdtRefs(text, refs, () => '').trim();
  if (trimmed.length > 0) return 'mixed-or-text';
  const hasImg = refs.some((ref) => ref.kind === 'image');
  const hasFile = refs.some((ref) => ref.kind === 'file');
  if (hasImg && !hasFile) return 'image-only';
  if (hasFile && !hasImg) return 'file-only';
  return 'mixed-or-text';
}

export function stripXdtFileLinks(text: string): string {
  const refs = parseXdtRefs(text).filter((ref) => ref.kind === 'file');
  return replaceXdtRefs(text, refs, () => '');
}

export function stripXdtImageLinks(text: string): string {
  const refs = parseXdtRefs(text).filter((ref) => ref.kind === 'image');
  return replaceXdtRefs(text, refs, () => '');
}

export interface XdtFileLink {
  alt: string;
  absPath: string;
}

export function collectXdtFileLinks(text: string): XdtFileLink[] {
  const seen = new Map<string, XdtFileLink>();
  for (const ref of parseXdtRefs(text)) {
    if (ref.kind !== 'file') continue;
    const absPath = xdtFileUrlToAbsPath(ref.url);
    if (seen.has(absPath)) continue;
    seen.set(absPath, { alt: ref.alt, absPath });
  }
  return Array.from(seen.values());
}

export function collectXdtImageRefs(text: string): XdtImageRef[] {
  return parseXdtRefs(text)
    .filter((ref) => ref.kind === 'image')
    .map(({ alt, url, start, end }) => ({ alt, url, start, end }));
}

export type XdtFileRef = XdtImageRef;

export function collectXdtFileRefs(text: string): XdtFileRef[] {
  return parseXdtRefs(text)
    .filter((ref) => ref.kind === 'file')
    .map(({ alt, url, start, end }) => ({ alt, url, start, end }));
}

export interface XdtRefTransform {
  image?: (ref: XdtImageRef) => string;
  file?: (ref: XdtFileRef) => string;
}

export function transformXdtRefs(text: string, transform: XdtRefTransform): string {
  const refs = parseXdtRefs(text).filter((ref) =>
    ref.kind === 'image' ? transform.image !== undefined : transform.file !== undefined,
  );
  return replaceXdtRefs(text, refs, (ref) =>
    ref.kind === 'image'
      ? transform.image!({ alt: ref.alt, url: ref.url, start: ref.start, end: ref.end })
      : transform.file!({ alt: ref.alt, url: ref.url, start: ref.start, end: ref.end }),
  );
}

export function collectXdtImageUrls(text: string): string[] {
  const set = new Set<string>();
  for (const ref of collectXdtImageRefs(text)) set.add(ref.url);
  return Array.from(set);
}
