export const ISSUE_PUBLIC_NAME_MAX = 100;

export function normalizeIssuePublicName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > ISSUE_PUBLIC_NAME_MAX) {
    return null;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint === undefined ||
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    ) {
      return null;
    }
  }
  return value;
}
