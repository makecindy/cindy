const CSS_UNQUOTED_FONT_KEYWORDS = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
  '-apple-system',
  'blinkmacsystemfont',
  'inherit',
  'initial',
  'unset',
  'revert',
  'revert-layer',
]);

const CSS_SUBSTITUTION_FN_RE = /^(?:var|env)\(/i;

export function isCssFontKeyword(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return CSS_UNQUOTED_FONT_KEYWORDS.has(trimmed.toLowerCase());
}

export function isCssFontExpression(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return (
    hasUnquotedComma(trimmed) ||
    CSS_SUBSTITUTION_FN_RE.test(trimmed) ||
    isCssFontKeyword(trimmed)
  );
}

function isSingleQuotedString(value: string): boolean {
  if (value.length < 2) return false;
  const quote = value[0];
  if ((quote !== '"' && quote !== "'") || value[value.length - 1] !== quote) return false;
  for (let i = 1; i < value.length - 1; i += 1) {
    if (value[i] === '\\') {
      if (i + 1 >= value.length - 1) return false;
      i += 1;
      continue;
    }
    if (value[i] === quote) return false;
  }
  return true;
}

export function hasUnquotedComma(value: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (quote) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      return true;
    }
  }
  return false;
}

export function unquoteFontFamily(value: string): string {
  const trimmed = value.trim();
  if (!isSingleQuotedString(trimmed)) return trimmed;
  return trimmed.slice(1, -1).replace(/\\(["'\\])/g, '$1');
}

export function quoteFontFamily(family: string): string {
  const unquoted = unquoteFontFamily(family);
  if (!unquoted) return '';
  return `"${unquoted.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function formatFontFamilyCss(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (isCssFontExpression(trimmed) || isSingleQuotedString(trimmed)) return trimmed;
  return quoteFontFamily(trimmed);
}
