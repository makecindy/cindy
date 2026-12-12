const VISIBLE_PATTERN = /[^\s\p{Cf}\p{Cc}]/u;

export function hasUserVisibleText(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  return VISIBLE_PATTERN.test(text);
}
