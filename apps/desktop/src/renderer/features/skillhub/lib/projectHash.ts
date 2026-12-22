export function projectHash(normalizedPath: string): string {
  let h = 2166136261;
  for (let i = 0; i < normalizedPath.length; i++) {
    h ^= normalizedPath.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
