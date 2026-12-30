export function normalizeSearchText(text: string): string {
  const lower = text.toLowerCase();
  return /[\u0080-\uffff]/.test(lower) ? lower.normalize('NFC') : lower;
}

export function matchesSearchText(text: string, needle: string): boolean {
  return normalizeSearchText(text).includes(needle) || text.toLowerCase().includes(needle);
}
