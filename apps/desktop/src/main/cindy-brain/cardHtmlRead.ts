import { cardPrSlotKey as prSlotKey } from '@cindy/maker-shared';

export function decodeText(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (full, entity: string) => {
    const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()];
    const code = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : full;
  });
}

export function stripStyleAndScript(html: string): string {
  let stripped = html;
  let previous: string;
  do {
    previous = stripped;
    stripped = stripped.replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  } while (stripped !== previous);
  return stripped;
}

export function readAttr(attrs: string, name: string): string | undefined {
  const value = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1];
  return value === undefined ? undefined : decodeText(value);
}

export function readTaskArchiveButton(html: string): { key: string; auto: boolean } | undefined {
  for (const match of stripStyleAndScript(html).matchAll(/<button\b([^>]*)>/gi)) {
    const key = prSlotKey(readAttr(match[1], 'data-ghost-task-archive') ?? '');
    if (key) return { key, auto: /(?:^|\s)data-ghost-task-archive-auto(?:=|\s|$)/.test(match[1]) };
  }
  return undefined;
}
