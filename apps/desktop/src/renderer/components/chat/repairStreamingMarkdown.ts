import { isCarouselFenceLanguage } from '@cindy/maker-shared/markdown-carousel';

const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;

export function isOrdinaryFenceLanguage(info: string): boolean {
  return /^[\w+-]+$/.test(info) && !/\b(?:diff|patch|mermaid|math)\b/i.test(info) && !/^svg$/i.test(info) && !isCarouselFenceLanguage(info);
}

function scanFences(md: string) {
  let open = false;
  let fenceMarker = '';
  let info = '';
  let bodyLength = 0;
  const outside: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = FENCE_LINE.exec(line);
    if (m) {
      const marker = m[1][0];
      if (!open) {
        open = true;
        fenceMarker = m[1];
        info = m[2].trim();
        bodyLength = 0;
        continue;
      }
      if (
        marker === fenceMarker[0] &&
        m[1].length >= fenceMarker.length &&
        /^[ \t]*$/.test(m[2])
      ) {
        open = false;
        fenceMarker = '';
        continue;
      }
      if (open) bodyLength += line.length + 1;
      continue;
    }
    if (!open) outside.push(line);
    else bodyLength += line.length + 1;
  }
  return { open, outside: outside.join('\n'), fenceMarker, info, bodyLength };
}

export function endsWithLongOpenFence(md: string, threshold: number): boolean {
  if (md.length < threshold || !/(?:`{3}|~{3})/.test(md)) return false;
  const { open, info, bodyLength } = scanFences(md);
  return open && bodyLength >= threshold && isOrdinaryFenceLanguage(info);
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

function isBulletMarker(text: string, index: number): boolean {
  const next = text[index + 1];
  if (next !== ' ' && next !== '\t') return false;
  for (let i = index - 1; i >= 0; i--) {
    const c = text[i];
    if (c === '\n') return true;
    if (c !== ' ' && c !== '\t') return false;
  }
  return true;
}

function scanDelim(
  text: string,
  delim: '**' | '*',
): { count: number; last: number; mixed: boolean } {
  let count = 0;
  let last = -1;
  let mixed = false;
  for (let i = 0; i < text.length; ) {
    if (text[i] !== '*' || isEscaped(text, i)) {
      i++;
      continue;
    }
    let runEnd = i;
    while (runEnd < text.length && text[runEnd] === '*') runEnd++;
    const runLen = runEnd - i;
    if (runLen >= 3) mixed = true;
    else if (delim === '**' && runLen === 2) {
      count += 1;
      last = i;
    } else if (delim === '*' && runLen === 1 && !isBulletMarker(text, i)) {
      count += 1;
      last = i;
    }
    i = runEnd;
  }
  return { count, last, mixed };
}

function balanceEmphasis(md: string, delim: '**' | '*'): string {
  if (!md.includes(delim === '**' ? '**' : '*')) return md;
  const { count, last, mixed } = scanDelim(md, delim);
  if (mixed || count % 2 === 0 || last < 0) return md;
  const rest = md.slice(last + delim.length);
  if (rest.length === 0) return md;
  if (!rest.trim()) return md;
  if (rest.includes('\n')) return md;
  if (rest.includes('`')) return md;
  if (/^\s/.test(rest)) return md;
  return md + delim;
}

function repairTrailingImage(md: string): string {
  const lastNewline = md.lastIndexOf('\n');
  const lineStart = lastNewline + 1;
  let line = md.slice(lineStart);
  let changed = false;
  const closeParen = line.lastIndexOf('](');
  if (closeParen >= 0 && line.indexOf(')', closeParen + 2) === -1) {
    const imgOpen = line.lastIndexOf('![', closeParen);
    if (imgOpen >= 0 && line.indexOf(']', imgOpen + 2) === closeParen) {
      line = line.slice(0, imgOpen) + line.slice(imgOpen + 2, closeParen);
      changed = true;
    }
  }
  const open = line.lastIndexOf('![');
  if (open >= 0 && line.indexOf(']', open + 2) === -1) {
    line = line.slice(0, open) + line.slice(open + 2);
    changed = true;
  }
  return changed ? md.slice(0, lineStart) + line : md;
}

function repairTrailingLink(md: string): string {
  const lastNewline = md.lastIndexOf('\n');
  const lineStart = lastNewline + 1;
  const line = md.slice(lineStart);
  const closeParen = line.lastIndexOf('](');
  if (closeParen < 0 || line.indexOf(')', closeParen + 2) !== -1) return md;
  const open = line.lastIndexOf('[', closeParen);
  if (open < 0 || line.indexOf(']', open + 1) !== closeParen) return md;
  if (open > 0 && (line[open - 1] === '!' || line[open - 1] === '\\')) return md;
  return md.slice(0, lineStart + open) + line.slice(open + 1, closeParen);
}

export function repairStreamingMarkdown(md: string): string {
  if (md.length === 0) return md;
  const { open, outside, fenceMarker } = scanFences(md);
  if (open) {
    return md.endsWith('\n') ? `${md}${fenceMarker}` : `${md}\n${fenceMarker}`;
  }
  let tickWidth = 0;
  let codeHasBracket = false;
  let repairFrom = 0;
  for (let i = 0; i < outside.length; i++) {
    if (outside[i] === '\n') {
      codeHasBracket = false;
      repairFrom = 0;
    }
    if (tickWidth && outside[i] === '[') codeHasBracket = true;
    if (outside[i] !== '`' || (!tickWidth && isEscaped(outside, i))) continue;
    const start = i;
    while (outside[i + 1] === '`') i++;
    const width = i - start + 1;
    if (!tickWidth) {
      tickWidth = width;
    } else if (width === tickWidth) {
      tickWidth = 0;
      if (codeHasBracket) repairFrom = md.length - (outside.length - i - 1);
      codeHasBracket = false;
    }
  }
  if (tickWidth) return md;
  let t = md.slice(repairFrom);
  if (t.includes('![')) t = repairTrailingImage(t);
  if (t.includes('](')) t = repairTrailingLink(t);
  t = md.slice(0, repairFrom) + t;
  t = balanceEmphasis(t, '**');
  t = balanceEmphasis(t, '*');
  return t;
}
