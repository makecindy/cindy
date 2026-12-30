export const IMAGE_CSP_SCHEMES = [
  'data:',
  'blob:',
  'https:',
  'http:',
  'xdt-image:',
  'xdt-file:',
  'xdt-video:',
  'xdt-model:',
  'cindy-remote-media:',
  'cindy-media:',
] as const;

const PAGE_SCHEME = 'file:';
const SCHEME_RE = /^\s*([a-z][a-z0-9+.-]*:)/i;
const LOADABLE_SCHEMES: ReadonlySet<string> = new Set([...IMAGE_CSP_SCHEMES, PAGE_SCHEME]);

export function isLoadableImageSource(src: string): boolean {
  const scheme = SCHEME_RE.exec(src)?.[1]?.toLowerCase();
  return !scheme || LOADABLE_SCHEMES.has(scheme);
}
