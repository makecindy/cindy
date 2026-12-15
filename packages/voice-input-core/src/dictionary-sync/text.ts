export const MAX_DICTIONARY_TERM_CHARS = 120;

export function normalizeDictionaryTermText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, MAX_DICTIONARY_TERM_CHARS)
    .trim();
}

export function dictionaryTermKey(text: unknown): string {
  return normalizeDictionaryTermText(text).toLowerCase();
}
