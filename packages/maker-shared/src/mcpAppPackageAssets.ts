const mime = new Map(Object.entries({
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.gif': 'image/gif', '.avif': 'image/avif', '.ico': 'image/x-icon',
}));
export function decodeAssetPath(pathname: string): string | undefined {
  if (pathname.length > 256 * 12) return;
  const segments = pathname.split('/').map(segment => decodeURIComponent(segment));
  for (const segment of segments) {
    if (segment.length > 64 || !/^[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd} ._-]*$/u.test(segment) ||
        /[. ]$|\p{Default_Ignorable_Code_Point}/u.test(segment)) return;
    const name = segment.normalize('NFKC').toUpperCase();
    if (/^(?:MAIN\.JS|GHOST\.JSON)$|^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/.test(name)) return;
  }
  const relative = segments.join('/');
  return relative.length <= 256 ? relative : undefined;
}

export function pluginAssetType(relative: string): string | undefined {
  const extension = relative.lastIndexOf('.');
  if (extension <= relative.lastIndexOf('/') + 1) return;
  return mime.get(relative.slice(extension).toLowerCase());
}
