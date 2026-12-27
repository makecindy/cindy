const IMPORT_TOKEN = /(^|[\s(])@([^\s`'"()<>[\]{}]+)/g;

function* importMatches(text: string) {
  let fence: string | null = null;
  let offset = 0;
  for (const line of text.split(/(\r?\n)/)) {
    const start = offset;
    offset += line.length;
    if (line === '\n' || line === '\r\n') continue;
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) {
      if (marker === fence) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    let partStart = start;
    for (const [index, part] of line.split(/(`+[^`]*`+)/).entries()) {
      if (index % 2 === 0) {
        for (const match of part.matchAll(IMPORT_TOKEN)) {
          yield { token: match[2], start: partStart + match.index + match[1].length + 1 };
        }
      }
      partStart += part.length;
    }
  }
}

export function importTokens(text: string): string[] {
  return Array.from(importMatches(text), ({ token }) => token);
}

export function replaceImportTokens(
  text: string, replacements: ReadonlyMap<string, string>, projectText: (part: string) => string = part => part,
): string {
  if (!replacements.size) return projectText(text);
  // Generated paths already point at their destination. Only project the surrounding source text.
  let output = '';
  let cursor = 0;
  for (const { token, start } of importMatches(text)) {
    const next = replacements.get(token);
    if (next === undefined) continue;
    output += projectText(text.slice(cursor, start)) + next;
    cursor = start + token.length;
  }
  return output + projectText(text.slice(cursor));
}
