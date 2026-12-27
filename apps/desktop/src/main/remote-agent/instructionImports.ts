import path from 'node:path';

export function relativeBetween(fromDir: string, to: string): string {
  const anchor = `/${Array.from({ length: 64 }, () => 'a').join('/')}`;
  const relative = path.posix.relative(path.posix.join(anchor, fromDir), path.posix.join(anchor, to));
  return relative || '.';
}

const IMPORT_TOKEN = /(^|[\s(])@([^\s`'"()<>[\]{}]+)/g;

function mapOutsideCode(text: string, map: (part: string) => string): string {
  let fence: string | null = null;
  return text.split(/(\r?\n)/).map((line) => {
    if (line === '\n' || line === '\r\n') return line;
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) {
      if (marker === fence) fence = null;
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    return line.split(/(`+[^`]*`+)/).map((part, index) => (index % 2 === 1 ? part : map(part))).join('');
  }).join('');
}

export function importTokens(text: string): string[] {
  const tokens: string[] = [];
  mapOutsideCode(text, (part) => {
    for (const match of part.matchAll(IMPORT_TOKEN)) tokens.push(match[2]);
    return part;
  });
  return tokens;
}

export function replaceImportTokens(text: string, replacements: ReadonlyMap<string, string>): string {
  if (!replacements.size) return text;
  return mapOutsideCode(text, (part) => part.replace(IMPORT_TOKEN, (whole, prefix: string, token: string) => {
    const next = replacements.get(token);
    return next === undefined ? whole : `${prefix}@${next}`;
  }));
}
