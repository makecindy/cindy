export function isSafeBranchBaseRef(baseRef: string): boolean {
  if (!baseRef || baseRef.length > 300 || baseRef.startsWith('-')) return false;
  if (/[\0-\x20\x7f]/.test(baseRef)) return false;
  if (baseRef === 'HEAD' || baseRef === '@') return false;
  if (baseRef.includes('\\') || baseRef.includes('..') || baseRef.includes('@{')) return false;
  if (/[~^:?*]/.test(baseRef) || baseRef.includes('[')) return false;
  if (baseRef.includes('//') || baseRef.endsWith('/') || baseRef.endsWith('.')) return false;
  return true;
}
