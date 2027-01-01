import path from 'node:path';

export type ReservedMediaScheme = 'xdt-video' | 'xdt-model';

export const RESERVED_VIDEO_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

export const RESERVED_MODEL_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};

export function reservedVideoHosts(businessDataDir: () => string): Record<string, () => string> {
  return { 'lizi-art-media-videos': () => path.join(businessDataDir(), 'cc-agent', 'lizi-art-media', 'videos') };
}

export function reservedModelHosts(businessDataDir: () => string): Record<string, () => string> {
  return { 'mivo-3d-cache': () => path.join(businessDataDir(), 'cc-agent', 'lizi-mivo-models') };
}

export function createReservedMediaResolver(
  scheme: ReservedMediaScheme,
  hosts: Readonly<Record<string, () => string>>,
  mimeByExt: Readonly<Record<string, string>>,
) {
  return function resolveSafe(url: string): { absPath: string; mimeType: string } {
    if (typeof url !== 'string' || !url.startsWith(`${scheme}://`)) {
      throw new Error(`${scheme}: invalid url`);
    }
    if (url.includes('?') || url.includes('#')) {
      throw new Error(`${scheme}: malformed url`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`${scheme}: malformed url`);
    }
    if (parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
      throw new Error(`${scheme}: malformed url`);
    }
    let host: string;
    let filename: string;
    try {
      host = decodeURIComponent(parsed.hostname);
      const pathnameRaw = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname;
      filename = decodeURIComponent(pathnameRaw);
    } catch {
      throw new Error(`${scheme}: malformed url`);
    }
    if (!host || !filename || host.includes('..') || host.includes('\0') || filename.includes('..') ||
        filename.includes('\0') || filename.includes('/') || filename.includes('\\')) {
      throw new Error(`${scheme}: path out of bounds`);
    }
    const reservedDirFn = Object.prototype.hasOwnProperty.call(hosts, host) ? hosts[host] : undefined;
    if (!reservedDirFn) throw new Error(`${scheme}: unknown host`);
    const baseDir = path.resolve(reservedDirFn());
    const absPath = path.resolve(baseDir, filename);
    if (!absPath.startsWith(baseDir + path.sep)) throw new Error(`${scheme}: path out of bounds`);
    const ext = path.extname(filename).toLowerCase();
    return { absPath, mimeType: mimeByExt[ext] ?? 'application/octet-stream' };
  };
}
